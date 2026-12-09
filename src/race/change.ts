import {hash,requireThat} from "../format/frames.js";
import {entries,fields,integer,key,order,text,unique} from "../format/records.js";
import {type Course,type Gate,gate,validateGateSequence} from "./course.js";

/**
 * 布置版本标识。原登记赛道（Course 中的首轮/次轮门点序列）永远是
 * "original" 版本；每一次登记的改设拥有自己的编号，新尝试绑定到对应编号，
 * 旧尝试继续按原布置复核，两条路线互不顶替。
 */
export const ORIGINAL_LAYOUT="original";

export interface CourseChange {
  /** 改设通知编号，重发同一编号且内容一致时视为重复登记 */
  id:string;
  /** 通知/改设名称 */
  title:string;
  /** 本次改设适用的轮次（一份通知可同时覆盖先出发组与后出发组） */
  heatIds:string[];
  /** 实际生效位置：新门点序列中改设起始/换位的门点编号 */
  effectiveGate:string;
  /** 改设实际生效的比赛时钟时刻（整数毫秒），可为空 */
  effectiveAt:number|null;
  /** 完整改设通知被复核站收到的比赛时钟时刻，可为空 */
  receivedAt:number|null;
  /** 新门点布置的完整有序序列（仍以 Start 起、Finish 止） */
  gates:Gate[];
  /** 新门点的补充设备权限：设备编号 -> 允许观测的新门点 */
  devices:ReadonlyMap<string,ReadonlySet<string>>;
  /** 规范化内容摘要，绑定登记文件与重发内容 */
  digest:string;
}

interface ChangeDeviceRow {
  id:string;
  gates:string[];
}

const clockMax=2_000_000_000_000;

function canonical(change:CourseChange){
  return {
    id:change.id,title:change.title,heatIds:[...change.heatIds],
    effectiveGate:change.effectiveGate,effectiveAt:change.effectiveAt,receivedAt:change.receivedAt,
    gates:change.gates.map(g=>({id:g.id,label:g.label,minimum:g.minimum,maximum:g.maximum})),
    devices:[...change.devices].sort(([a],[b])=>order(a,b))
      .map(([id,gates])=>({id,gates:[...gates].sort(order)}))
  };
}

export function changeDigest(change:CourseChange):string{
  return hash(JSON.stringify(canonical(change)));
}

function parseDeviceCoverage(raw:unknown,gates:Gate[],course:Course):ChangeDeviceRow[]{
  const sensors=new Set(course.sensorIds());
  return entries(raw,500).map(rowRaw=>{
    const row=fields(rowRaw,["id","gates"]);
    const id=key(row.id);
    const gateIds=entries(row.gates,80).map(value=>key(value));
    unique(gateIds,value=>value,"permit_gate");
    requireThat(gateIds.length>0,"change_device_permit",0,"改设补充权限至少包含一个门点");
    for(const gateId of gateIds){
      requireThat(gates.some(g=>g.id===gateId),"change_gate",0,"改设设备权限指向新布置之外的门点");
    }
    requireThat(sensors.has(id),"device_role",0,"改设权限只能分给已登记的计时设备");
    return {id,gates:gateIds};
  });
}

/**
 * 解析并校验一次改设登记。校验会确认：目标轮次存在、新门点序列合规、
 * 每个新门点都有登记设备（原登记权限或改设补充权限）覆盖。
 */
export function parseChange(raw:unknown,course:Course):CourseChange{
  const row=fields(raw,["id","title","gates"],0,
    ["heat","heats","effectiveGate","effectiveAt","receivedAt","devices"]);
  const id=key(row.id);
  const title=text(row.title);
  const gates=entries(row.gates,80).map(gate);
  validateGateSequence(gates,0);

  const heatIds:string[]=[];
  if(row.heat!==undefined) heatIds.push(key(row.heat));
  if(row.heats!==undefined){
    for(const value of entries(row.heats,2)) heatIds.push(key(value));
  }
  requireThat(heatIds.length>0,"change_heat",0,"改设须指明适用轮次");
  unique(heatIds,value=>value,"change_heat");
  for(const heatId of heatIds) course.heat(heatId,0);

  const effectiveGate=row.effectiveGate===undefined?gates[1]?.id??gates.at(-1)!.id:key(row.effectiveGate);
  requireThat(gates.some(g=>g.id===effectiveGate),"change_effective_gate",0,"实际生效位置不在新门点布置中");

  const effectiveAt=row.effectiveAt===undefined?null:integer(row.effectiveAt,0,clockMax);
  const receivedAt=row.receivedAt===undefined?null:integer(row.receivedAt,0,clockMax);

  const coverageRows=row.devices===undefined?[]:parseDeviceCoverage(row.devices,gates,course);
  const devices=new Map<string,Set<string>>();
  for(const item of coverageRows){
    requireThat(!devices.has(item.id),"change_device",0,"改设设备权限重复");
    devices.set(item.id,new Set(item.gates));
  }

  // 新关卡必须有真实设备覆盖：原登记对该轮同名门点的权限，或改设声明的补充权限。
  const sensorIds=course.sensorIds();
  for(const heatId of heatIds){
    for(const gate of gates){
      const baseCovered=sensorIds.some(deviceId=>course.permitsGate(deviceId,heatId,gate.id));
      const changeCovered=[...devices.values()].some(set=>set.has(gate.id));
      requireThat(baseCovered||changeCovered,"gate_uncovered",0,"改设门点缺少已登记设备");
    }
  }

  const change:CourseChange={id,title,heatIds,effectiveGate,effectiveAt,receivedAt,gates,devices,digest:""};
  change.digest=changeDigest(change);
  return change;
}

export interface ChangeRegistration {
  change:CourseChange;
  state:"accepted"|"repeat";
}

/**
 * 改设登记册。一次复核站会话可加载一份登记文件（单条改设、{changes:[...]}
 * 登记册或数组），重发同编号同内容的通知返回 repeat 且不产生第二条布置；
 * 同编号不同内容按冲突拒绝。
 */
export class ChangeBook {
  private readonly byId=new Map<string,CourseChange>();
  private readonly order:string[]=[];

  constructor(readonly course:Course, raw?:unknown){
    if(raw!==undefined) this.registerDocument(raw);
  }

  /** 登记册内容摘要随登记/重发状态实时计算，供公告绑定与复算。 */
  get digest():string{
    const list=this.order.map(id=>this.byId.get(id)!).sort((a,b)=>order(a.id,b.id))
      .map(canonical);
    return hash(JSON.stringify(list));
  }

  registerDocument(raw:unknown):ChangeRegistration[]{
    if(Array.isArray(raw)) return raw.map(item=>this.register(item));
    if(raw!==null&&typeof raw==="object"&&!Array.isArray(raw)&&
      Object.hasOwn(raw as Record<string,unknown>,"changes")){
      const doc=raw as {changes:unknown};
      return entries(doc.changes,500).map(item=>this.register(item));
    }
    return [this.register(raw)];
  }

  register(raw:unknown):ChangeRegistration{
    const change=parseChange(raw,this.course);
    const prior=this.byId.get(change.id);
    if(prior){
      requireThat(prior.digest===change.digest,"change_conflict",0,
        "同一改设编号重发了不同的门点布置");
      return {change:prior,state:"repeat"};
    }
    this.byId.set(change.id,change);
    this.order.push(change.id);
    return {change,state:"accepted"};
  }

  list():CourseChange[]{
    return this.order.map(id=>this.byId.get(id)!);
  }

  get(id:string):CourseChange|undefined{
    return this.byId.get(id);
  }

  require(id:string,at=0):CourseChange{
    const change=this.byId.get(id);
    requireThat(change,"change_unknown",at,"裁判记录指向未登记的改设");
    return change;
  }

  /** 按登记顺序返回适用于某轮的改设（旧通知重发不会改变顺序）。 */
  forHeat(heatId:string):CourseChange[]{
    return this.list().filter(change=>change.heatIds.includes(heatId));
  }

  /** 某次尝试应使用的门点序列。 */
  gatesFor(heatId:string,layout:string):Gate[]{
    if(layout===ORIGINAL_LAYOUT) return this.course.heat(heatId).gates;
    const change=this.require(layout);
    requireThat(change.heatIds.includes(heatId),"change_heat",0,"改设不适用于此轮次");
    return change.gates;
  }

  /** 改设的时间阈值：优先实际生效时刻，其次完整通知收到时刻。 */
  threshold(change:CourseChange):number|null{
    return change.effectiveAt??change.receivedAt;
  }

  /**
   * 为在比赛时钟 at 时刻首次出发的尝试选择初始布置：已越过生效阈值的最新
   * 改设，否则原布置。门点实测匹配仍会在脉冲处理时做最终核对。
   */
  layoutAt(heatId:string,at:number):string{
    let chosen=ORIGINAL_LAYOUT;
    for(const change of this.forHeat(heatId)){
      const threshold=this.threshold(change);
      if(threshold!==null&&at>=threshold) chosen=change.id;
    }
    return chosen;
  }

  /**
   * 设备在指定布置下能否观测某门点：原赛道登记权限始终有效（旧尝试按旧路线
   * 复核）；新布置允许改设登记中声明的补充设备权限。
   */
  allowsGate(deviceId:string,heatId:string,layout:string,gateId:string):boolean{
    if(this.course.permitsGate(deviceId,heatId,gateId)) return true;
    if(layout===ORIGINAL_LAYOUT) return false;
    const change=this.byId.get(layout);
    return !!change?.devices.get(deviceId)?.has(gateId);
  }
}

/** 命名别名：改设登记册在复核材料中也可称作 ChangeRegistry。 */
export { ChangeBook as ChangeRegistry };
