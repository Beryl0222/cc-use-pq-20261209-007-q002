import {type Replayed} from "../intake/replay.js";
import {requireThat} from "../format/frames.js";
import {order} from "../format/records.js";
import {type CourseChange,type ChangeBook,ORIGINAL_LAYOUT} from "../race/change.js";
import {type AttemptView} from "../race/attempts.js";

export type ChangeCategory="unaffected_finished"|"retained"|"rerun_confirmed"|"rerun_pending"|
  "retain_pending"|"new_layout"|"in_progress_original"|"not_started";

type QueueKey=keyof ChangeTargetReport["queue"];

const categoryQueue:Record<ChangeCategory,QueueKey>={
  unaffected_finished:"unaffectedFinished",
  retained:"retained",
  rerun_confirmed:"rerunConfirmed",
  rerun_pending:"rerunPending",
  retain_pending:"retainPending",
  new_layout:"newLayout",
  in_progress_original:"inProgress",
  not_started:"notStarted"
};

export interface ChangeTargetRow {
  bib:string;
  name:string;
  nation:string;
  group:string;
  /** 该选手与本次改设相关的全部尝试（原尝试 + 绑定改设的尝试） */
  attempts:Array<{
    ordinal:number;layout:string;status:string;counted:boolean;
    marks:number;startedAt:number|null;lastAt:number|null;
    passedEffective:boolean;elapsed:number|null;
    disposition:{decision:string;official:string;reason:string}|null;
    ruling:{decision:string;official:string}|null;
  }>;
  /** 站点给出的适用规则分类 */
  category:ChangeCategory;
}

export interface ChangeTargetReport {
  heat:string;
  heatLabel:string;
  effectiveGate:string;
  effectiveGateLabel:string;
  declaredAt:number|null;
  receivedAt:number|null;
  /** 实测到的新布置首个门点（实际生效位置的证据） */
  observedEffective:{gate:string;at:number;device:string;proofFrom:number;proofTo:number}|null;
  queue:{
    unaffectedFinished:string[];
    retained:string[];
    rerunConfirmed:string[];
    rerunPending:string[];
    retainPending:string[];
    newLayout:string[];
    inProgress:string[];
    notStarted:string[];
  };
  rows:ChangeTargetRow[];
}

export interface ChangeReport {
  changes:Array<{
    id:string;title:string;digest:string;effectiveGate:string;
    effectiveAt:number|null;receivedAt:number|null;heatIds:string[];
    targets:ChangeTargetReport[];
  }>;
  tapeFailure:Replayed["failure"];
}

function compactAttempt(change:CourseChange,_heatId:string,view:AttemptView){
  // 按门点编号判断该次尝试是否已通过改设的换位/生效门点；
  // 不同布置的门点编号不同时天然不会匹配，避免旧门点顶替新关卡。
  const passedEffective=view.marks.some(mark=>mark.gate===change.effectiveGate);
  return {
    ordinal:view.ordinal,layout:view.layout,status:view.status,counted:view.counted,
    marks:view.marks.length,startedAt:view.startedAt,
    lastAt:view.marks.at(-1)?.at??null,elapsed:view.elapsed,passedEffective,
    disposition:view.disposition?{decision:view.disposition.decision,official:view.disposition.official,
      reason:view.disposition.reason}:null,
    ruling:view.ruling?{decision:view.ruling.decision,official:view.ruling.official}:null
  };
}

function classify(change:CourseChange,heatId:string,bib:string,views:AttemptView[],startThreshold:number|null):ChangeCategory{
  const original=views.filter(v=>v.layout===ORIGINAL_LAYOUT);
  const amended=views.filter(v=>v.layout===change.id);
  const counted=views.find(v=>v.counted)??views.at(-1)!;
  const originalActive=original.at(-1);

  const rerunDisposition=original.some(v=>v.disposition?.decision==="rerun");
  const retainDisposition=original.some(v=>v.disposition?.decision==="retain");

  if(rerunDisposition){
    const newRun=amended.at(-1);
    if(newRun?.ruling?.decision==="clear") return "rerun_confirmed";
    return "rerun_pending";
  }
  if(retainDisposition){
    return "retained";
  }
  if(counted.layout===change.id){
    return counted.status==="waiting"?"new_layout":"new_layout";
  }
  if(originalActive){
    if(originalActive.status==="finished") return "unaffected_finished";
    if(originalActive.status==="waiting") return "not_started";
    // 已出发未跑完：若出发早于完整通知锚点，属于待裁判适用规则处置的受影响尝试。
    if(startThreshold!==null&&originalActive.startedAt!==null&&originalActive.startedAt<startThreshold){
      return "retain_pending";
    }
    return "in_progress_original";
  }
  return "not_started";
}

function targetReport(replay:Replayed,change:CourseChange,heatId:string):ChangeTargetReport{
  const {course,attempts}=replay.meet;
  const heat=course.heat(heatId);
  const threshold=change.receivedAt??change.effectiveAt;
  const rows:ChangeTargetRow[]=[];
  const queue:ChangeTargetReport["queue"]={
    unaffectedFinished:[],retained:[],rerunConfirmed:[],rerunPending:[],retainPending:[],
    newLayout:[],inProgress:[],notStarted:[]
  };
  let observed:ChangeTargetReport["observedEffective"]=null;

  for(const skier of course.skiers().sort((a,b)=>order(a.bib,b.bib))){
    if(!skier.allowed.has(heatId)) continue;
    const run=attempts.for(heatId,skier.bib);
    const related=run.attempts.filter(view=>view.layout===ORIGINAL_LAYOUT||view.layout===change.id);
    const category=classify(change,heatId,skier.bib,related,threshold);
    queue[categoryQueue[category]].push(skier.bib);
    for(const view of related){
      if(view.layout===change.id&&view.marks.length){
        // 新布置上的实测门点作为实际生效位置证据；优先取生效门点，否则取最后实测门点。
        const target=view.marks.find(m=>m.gate===change.effectiveGate)??view.marks.at(-1)!;
        if(!observed||target.at<observed.at){
          observed={gate:target.gate,at:target.at,device:target.device,
            proofFrom:target.proof.from,proofTo:target.proof.to};
        }
      }
    }
    rows.push({
      bib:skier.bib,name:skier.name,nation:skier.nation,group:skier.group,category,
      attempts:related.map(view=>compactAttempt(change,heatId,view))
    });
  }

  const effectiveGate=change.gates.find(g=>g.id===change.effectiveGate)??change.gates.at(-1)!;
  return {
    heat:heatId,heatLabel:heat.label,effectiveGate:change.effectiveGate,
    effectiveGateLabel:effectiveGate.label,declaredAt:change.effectiveAt,receivedAt:change.receivedAt,
    observedEffective:observed,queue,rows
  };
}

/**
 * 改设复核报告：登记一次改设的实际生效位置（声明位置 + 实测门点证据），
 * 并按规则把每位选手的原尝试归入已完赛不受影响、确认保留、待重跑、
 * 重跑已确认计入等类别。裁判的 retain/rerun 记录来自计时来件，分块与重发
 * 不改变核对结果。
 */
export function changeReport(replay:Replayed,changeId?:string):ChangeReport{
  const book:ChangeBook=replay.changes;
  const changes=changeId===undefined?book.list():[book.require(changeId,0)];
  requireThat(changes.length>0,"change_empty",0,"没有已登记的改设");
  return {
    tapeFailure:replay.failure,
    changes:changes.map(change=>({
      id:change.id,title:change.title,digest:change.digest,effectiveGate:change.effectiveGate,
      effectiveAt:change.effectiveAt,receivedAt:change.receivedAt,heatIds:[...change.heatIds],
      targets:change.heatIds.map(heatId=>targetReport(replay,change,heatId))
    }))
  };
}

/** 只回读登记册本身（不重放来件），用于登记核对与重发幂等确认。 */
export function changeRegistry(book:ChangeBook){
  return {digest:book.digest,changes:book.list().map(change=>({
    id:change.id,title:change.title,digest:change.digest,
    heatIds:[...change.heatIds],effectiveGate:change.effectiveGate,
    effectiveAt:change.effectiveAt,receivedAt:change.receivedAt,
    gates:change.gates.map(g=>({id:g.id,label:g.label,minimum:g.minimum,maximum:g.maximum})),
    devices:[...change.devices].map(([id,gates])=>({id,gates:[...gates]}))
  }))};
}

/** 工作队列视角别名：改设报告内含各规则分类队列。 */
export { changeReport as changeQueue };
