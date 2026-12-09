import {type Replayed} from "../intake/replay.js";
import {type Receipt,requireThat} from "../format/frames.js";
import {order} from "../format/records.js";
import {ORIGINAL_LAYOUT} from "../race/change.js";

interface StationMark {
  gate:string;
  bib:string;
  at:number;
  proof:Receipt;
  device:string;
  layout:string;
}

export interface LayoutStationGroup {
  layout:string;
  recorded:number;
  devices:string[];
  earliest:StationMark|null;
  latest:StationMark|null;
  marks:Array<{bib:string;at:number;proof:Receipt;device:string}>;
}

export interface GateStationRow {
  gate:string;
  label:string;
  recorded:number;
  waiting:string[];
  devices:Array<[string,number]>;
  earliest:StationMark|null;
  latest:StationMark|null;
  /** 按布置版本拆分的实测观测，旧门点记录不会并入新关卡 */
  byLayout:LayoutStationGroup[];
}

function collectMarks(replay:Replayed,heat:string):StationMark[]{
  const allMarks:StationMark[]=[];
  for(const row of replay.meet.attempts.allAttempts(heat)){
    for(const mark of row.view.marks){
      allMarks.push({gate:mark.gate,bib:row.bib,at:mark.at,proof:mark.proof,
        device:mark.device,layout:row.view.layout});
    }
  }
  return allMarks;
}

function waitingMap(replay:Replayed,heat:string):Map<string,string[]>{
  const waitingByGate=new Map<string,string[]>();
  for(const run of replay.meet.attempts.all(heat)){
    if(run.nextGate){
      const bids=waitingByGate.get(run.nextGate)??[];
      bids.push(run.bib);
      waitingByGate.set(run.nextGate,bids);
    }
  }
  return waitingByGate;
}

function describeGate(replay:Replayed,heat:string,gateId:string,gateLabel:string,
  allMarks:StationMark[],waitingByGate:Map<string,string[]>,layoutIds:string[]):GateStationRow{
  const marks=allMarks.filter(record=>record.gate===gateId);
  const histogram=new Map<string,number>();
  for(const mark of marks) histogram.set(mark.device,(histogram.get(mark.device)??0)+1);
  const sorted=[...marks].sort((a,b)=>a.at-b.at||order(a.bib,b.bib));
  const byLayout=layoutIds.map(layout=>{
    const rows=[...marks.filter(mark=>mark.layout===layout)]
      .sort((a,b)=>a.at-b.at||order(a.bib,b.bib));
    return {
      layout,recorded:rows.length,
      devices:[...new Set(rows.map(mark=>mark.device))].sort(order),
      earliest:rows[0]??null,latest:rows.at(-1)??null,
      marks:rows.map(mark=>({bib:mark.bib,at:mark.at,proof:mark.proof,device:mark.device}))
    };
  }).filter(group=>group.recorded>0);
  return {
    gate:gateId,label:gateLabel,recorded:marks.length,
    waiting:waitingByGate.get(gateId)??[],
    devices:[...histogram].sort(([a],[b])=>order(a,b)),
    earliest:sorted[0]??null,latest:sorted.at(-1)??null,byLayout
  };
}

/**
 * 门点观测汇总。返回与既有合同一致的门点行数组（按登记门点顺序）；
 * 每个门点额外给出 byLayout 分组，使改设前后的实测记录各归各的路线。
 * 新布置独有的门点追加在数组末尾。
 */
export function stationReport(replay:Replayed,heat:string):GateStationRow[]{
  const lane=replay.meet.course.heat(heat);
  const allMarks=collectMarks(replay,heat);
  const waitingByGate=waitingMap(replay,heat);
  const layoutIds=[ORIGINAL_LAYOUT,...replay.changes.forHeat(lane.id).map(change=>change.id)];
  const rows=lane.gates.map(gate=>describeGate(replay,heat,gate.id,gate.label,allMarks,waitingByGate,layoutIds));
  for(const change of replay.changes.forHeat(lane.id)){
    for(const gate of change.gates){
      if(!lane.gates.some(base=>base.id===gate.id)){
        rows.push(describeGate(replay,heat,gate.id,gate.label,allMarks,waitingByGate,layoutIds));
      }
    }
  }
  return rows;
}

/** 按布置版本组织的门点观测，用于改设复核站对照新旧路线。 */
export function stationLayouts(replay:Replayed,heat:string){
  const lane=replay.meet.course.heat(heat);
  const allMarks=collectMarks(replay,heat);
  const waitingByGate=waitingMap(replay,heat);
  const layoutIds=[ORIGINAL_LAYOUT,...replay.changes.forHeat(lane.id).map(change=>change.id)];
  return {heat:lane.id,layouts:layoutIds.map(layout=>({
    layout,
    gates:replay.changes.gatesFor(lane.id,layout).map(gate=>
      describeGate(replay,heat,gate.id,gate.label,allMarks,waitingByGate,layoutIds))
  }))};
}

export function deviceWindow(replay:Replayed,device:string,heat:string){
  replay.meet.course.heat(heat);
  const calibration=replay.meet.clocks.report().find(clock=>clock.device===device&&clock.heat===heat);
  const pulses=[];
  // 跨全部尝试汇总该设备的真实脉冲，重跑前后的记录都可回到原始证据。
  for(const row of replay.meet.attempts.allAttempts(heat)){
    for(const mark of row.view.marks){
      if(mark.device===device) pulses.push({bib:row.bib,attempt:row.view.ordinal,layout:row.view.layout,
        gate:mark.gate,tick:mark.tick,time:mark.at,proof:mark.proof,calibration:mark.calibration});
    }
  }
  pulses.sort((a,b)=>a.tick-b.tick||a.proof.from-b.proof.from);
  requireThat(calibration||pulses.length,"device_empty",0,"在此轮没有收到对应设备的校时或门点记录");
  return {device,heat,calibration:calibration??null,pulses};
}

export function groupClearance(replay:Replayed,heat:string){
  const station=replay.meet.course.heat(heat);
  const groups=new Map<string,{flight:string;waiting:string[];complete:string[];closed:string[]}>();
  for(const run of replay.meet.attempts.all(heat)){
    const name=replay.meet.course.skier(run.bib).group;
    const current=groups.get(name)??{flight:name,waiting:[],complete:[],closed:[]};
    if(run.status==="finished"){
      current.complete.push(run.bib);
    }else if(run.ruling){
      current.closed.push(run.bib);
    }else{
      current.waiting.push(run.bib);
    }
    groups.set(name,current);
  }
  return {heat:station.id,groups:[...groups.values()].sort((a,b)=>order(a.flight,b.flight))};
}
