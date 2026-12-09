import {type Receipt,requireThat} from "../format/frames.js";
import {type Pulse,type Verdict} from "../format/records.js";
import {type Calibrated} from "./clocks.js";
import {type Course,type Gate,type Heat} from "./course.js";
import {ChangeBook,ORIGINAL_LAYOUT} from "./change.js";

export interface Mark {
  gate:string;
  device:string;
  tick:number;
  at:number;
  proof:Receipt;
  calibration:Receipt;
}

export interface Ruling {
  decision:"clear"|"dnf"|"dns"|"dsq";
  reason:string;
  proof:Receipt;
  official:string;
}

/** 改设处置：裁判对原尝试的保留确认或重跑指令。 */
export interface Disposition {
  decision:"retain"|"rerun";
  reason:string;
  proof:Receipt;
  official:string;
  change:string;
}

interface Attempt {
  ordinal:number;
  /** 绑定的布置版本：original 或某次改设编号 */
  layout:string;
  /** 布置是否已由可区分门点或重跑指令确定 */
  confirmed:boolean;
  marks:Mark[];
  ruling:Ruling|null;
  disposition:Disposition|null;
}

export type RunStatus="waiting"|"on_course"|"awaiting_review"|"finished"|"dnf"|"dns"|"dsq";
export type AttemptStatus=RunStatus|"rerun";

export interface AttemptView {
  ordinal:number;
  layout:string;
  status:AttemptStatus;
  marks:readonly Mark[];
  ruling:Ruling|null;
  disposition:Disposition|null;
  elapsed:number|null;
  nextGate:string|null;
  remaining:number;
  startedAt:number|null;
  /** 是否为本轮当前计入/进行中的尝试 */
  counted:boolean;
}

export interface RunView {
  bib:string;
  heat:string;
  /** 当前（本轮实际使用）尝试的状态，保持既有查询合同 */
  status:RunStatus;
  marks:readonly Mark[];
  ruling:Ruling|null;
  elapsed:number|null;
  nextGate:string|null;
  remaining:number;
  /** 本轮实际使用的是第几次尝试（1 为原尝试，2 起为重跑） */
  attempt:number;
  /** 当前尝试绑定的布置版本 */
  layout:string;
  /** 当前原尝试是否经裁判确认按原布置保留 */
  retained:boolean;
  /** 当前尝试对应的改设编号（原布置保留时来自处置记录） */
  change:string|null;
  /** 该选手本轮的全部尝试（原尝试始终归档保留） */
  attempts:AttemptView[];
}

interface Run {
  attempts:Attempt[];
  active:number;
}

const runKey=(heat:Heat,bib:string)=>heat.id+"/"+bib;

function terminalStatus(a:Attempt,gates:Gate[]):RunStatus{
  const {marks,ruling}=a;
  if(ruling){
    return ruling.decision==="clear"?"finished":ruling.decision;
  }
  const complete=marks.length===gates.length;
  return complete?"awaiting_review":marks.length?"on_course":"waiting";
}

function attemptStatus(a:Attempt,gates:Gate[]):AttemptStatus{
  if(a.ruling) return terminalStatus(a,gates);
  if(a.disposition?.decision==="rerun") return "rerun";
  return terminalStatus(a,gates);
}

interface GateCandidate {
  layout:string;
  gate:Gate;
}

export class Attempts {
  private readonly runs=new Map<string,Run>();

  constructor(readonly course:Course, readonly changes:ChangeBook=new ChangeBook(course)){}

  private freshAttempt(ordinal:number,layout:string,confirmed:boolean):Attempt{
    return {ordinal,layout,confirmed,marks:[],ruling:null,disposition:null};
  }

  private getRun(heat:Heat,bib:string):Run{
    const id=runKey(heat,bib);
    let run=this.runs.get(id);
    if(!run){
      run={attempts:[this.freshAttempt(1,ORIGINAL_LAYOUT,false)],active:1};
      this.runs.set(id,run);
    }
    return run;
  }

  private activeAttempt(run:Run):Attempt{
    return run.attempts.find(a=>a.ordinal===run.active)??run.attempts.at(-1)!;
  }

  /**
   * 为 incoming 脉冲在当前进度位置解析门点与布置。已确认布置的尝试只接受
   * 该路线的门点；未确认时在所有已登记布置中按门点编号和分段时长实测匹配，
   * 旧门点不会被拿来顶替新关卡。
   */
  private resolveGate(heat:Heat,current:Attempt,pulse:Pulse,at:number,calibratedAt:number):GateCandidate{
    const position=current.marks.length;
    const layouts=current.confirmed?[current.layout]:[ORIGINAL_LAYOUT,...this.changes.forHeat(heat.id).map(c=>c.id)];
    const candidates:GateCandidate[]=[];
    for(const layout of layouts){
      const gates=this.changes.gatesFor(heat.id,layout);
      const gate=gates[position];
      if(gate&&gate.id===pulse.gate) candidates.push({layout,gate});
    }
    requireThat(candidates.length>0,"gate_sequence",at,"门点信号与参赛者当前赛道进度不匹配");
    const prior=current.marks.at(-1);
    let viable=candidates;
    if(prior){
      const interval=calibratedAt-prior.at;
      const inRange=candidates.filter(c=>c.gate.minimum<=interval&&interval<=c.gate.maximum);
      if(inRange.length>0) viable=inRange;
    }
    if(viable.length===1) return viable[0];
    const preferred=viable.find(c=>c.layout===current.layout)
      ??viable.find(c=>c.layout===this.changes.layoutAt(heat.id,calibratedAt))
      ??viable[0]!;
    return preferred;
  }

  pulse(pulse:Pulse, time:Calibrated){
    const at=pulse.receipt.from;
    const heat=this.course.heat(pulse.heat,at);
    this.course.admit(pulse.heat,pulse.bib,at);
    this.course.instrument(pulse.device,pulse.heat,"sensor",undefined,at);
    const id=runKey(heat,pulse.bib);
    let run=this.runs.get(id);
    if(!run){
      const layout=this.changes.layoutAt(heat.id,time.at);
      run={attempts:[this.freshAttempt(1,layout,false)],active:1};
      this.runs.set(id,run);
    }
    const current=this.activeAttempt(run);
    requireThat(!current.ruling,"run_closed",at,"本轮成绩已经裁定");
    if(heat.order===2&&current.marks.length===0){
      const first=this.for(this.course.heats[0].id,pulse.bib);
      requireThat(first.status==="finished","qualify",at,"未完成首轮裁定，不能接受第二轮起跑");
    }
    const resolution=this.resolveGate(heat,current,pulse,at,time.at);
    requireThat(this.changes.allowsGate(pulse.device,pulse.heat,resolution.layout,pulse.gate),
      "device_gate",at,"设备未登记本场次或门点");
    requireThat(heat.opens<=time.at&&time.at<heat.closes,"heat_time",at,"校时后计时落在比赛时间段之外");
    const prior=current.marks.at(-1);
    if(prior){
      const interval=time.at-prior.at;
      requireThat(resolution.gate.minimum<=interval&&interval<=resolution.gate.maximum,
        "split_time",at,"门点之间行进时长超出赛道界限");
    }
    const mark={gate:resolution.gate.id,device:pulse.device,tick:pulse.tick,at:time.at,
      proof:pulse.receipt,calibration:time.clock};
    current.marks.push(mark);
    if(resolution.layout!==current.layout){
      current.layout=resolution.layout;
      current.confirmed=true;
    }else if(current.marks.length>=2){
      // 起点不区分布置；第二个门点被实测接受后布置即确定。
      current.confirmed=true;
    }
  }

  private resolveChange(event:Verdict,heat:Heat,current:Attempt,at:number){
    if(event.change){
      const change=this.changes.require(event.change,at);
      requireThat(change.heatIds.includes(heat.id),"change_heat",at,"裁判记录指向的改设不适用于此轮次");
      return change;
    }
    const applicable=this.changes.forHeat(heat.id);
    requireThat(applicable.length>0,"change_unknown",at,"裁判处置未指明改设，且该轮没有已登记改设");
    return applicable.at(-1)!;
  }

  rule(event:Verdict){
    const at=event.receipt.from;
    const heat=this.course.heat(event.heat,at);
    this.course.admit(event.heat,event.bib,at);
    this.course.instrument(event.device,event.heat,"jury",undefined,at);
    const id=runKey(heat,event.bib);
    let run=this.runs.get(id);
    if(!run){
      run={attempts:[this.freshAttempt(1,ORIGINAL_LAYOUT,false)],active:1};
      this.runs.set(id,run);
    }
    const current=this.activeAttempt(run);
    requireThat(!current.ruling,"verdict_duplicate",at,"本轮已有裁判结果");
    const gates=this.changes.gatesFor(heat.id,current.layout);
    const complete=current.marks.length===gates.length;
    switch(event.decision){
      case "clear":
        requireThat(complete,"verdict_marks",at,"未有全部门点，不能认定完整成绩");
        current.ruling={decision:"clear",reason:event.reason,proof:event.receipt,official:event.device};
        break;
      case "dns":
        requireThat(!current.marks.length,"verdict_started",at,"已有起跑记录，不能认定为未出发");
        current.ruling={decision:"dns",reason:event.reason,proof:event.receipt,official:event.device};
        break;
      case "dnf":
        requireThat(current.marks.length&&!complete,"verdict_finished",at,"未完赛须已起跑且未完整抵达终点");
        current.ruling={decision:"dnf",reason:event.reason,proof:event.receipt,official:event.device};
        break;
      case "dsq":
        requireThat(current.marks.length,"verdict_marks",at,"无起跑记录，不能取消本轮成绩");
        current.ruling={decision:"dsq",reason:event.reason,proof:event.receipt,official:event.device};
        break;
      case "retain": {
        // 例外保留：仅适用于改设完整送达前已真实出发、仍按原布置进行的尝试，
        // 且必须有裁判确认记录。能否按原布置完成由裁判负责，站点核对手续与路线。
        requireThat(current.marks.length>0,"retain_started",at,"无真实出发记录，不能确认保留原尝试");
        const change=this.resolveChange(event,heat,current,at);
        requireThat(current.layout===ORIGINAL_LAYOUT,"retain_layout",at,"保留确认只适用于原布置尝试");
        const anchor=change.receivedAt??change.effectiveAt;
        const startedAt=current.marks[0]?.at;
        if(anchor!==null&&startedAt!==undefined){
          requireThat(startedAt<anchor,"retain_timing",at,"改设完整送达后才出发的尝试应走新布置");
        }
        current.disposition={decision:"retain",reason:event.reason,proof:event.receipt,
          official:event.device,change:change.id};
        break;
      }
      case "rerun": {
        // 重跑指令冻结并归档原尝试，随后开辟绑定新布置的新尝试；原尝试不删除。
        requireThat(current.marks.length>0,"rerun_started",at,"无真实出发记录，不能安排重跑");
        const change=this.resolveChange(event,heat,current,at);
        if(!current.confirmed) current.layout=ORIGINAL_LAYOUT;
        current.disposition={decision:"rerun",reason:event.reason,proof:event.receipt,
          official:event.device,change:change.id};
        const next=this.freshAttempt(run.attempts.length+1,change.id,true);
        run.attempts.push(next);
        run.active=next.ordinal;
        break;
      }
    }
    this.runs.set(id,run);
  }

  private viewAttempt(heat:Heat,a:Attempt,counted:boolean):AttemptView{
    const gates=this.changes.gatesFor(heat.id,a.layout);
    const status=attemptStatus(a,gates);
    const complete=a.marks.length===gates.length;
    const closed=!!a.ruling||a.disposition?.decision==="rerun";
    return {
      ordinal:a.ordinal,layout:a.layout,status,marks:[...a.marks],ruling:a.ruling,
      disposition:a.disposition,
      elapsed:complete?a.marks.at(-1)!.at-a.marks[0].at:null,
      nextGate:closed?null:gates[a.marks.length]?.id??null,
      remaining:Math.max(0,gates.length-a.marks.length),
      startedAt:a.marks[0]?.at??null,counted
    };
  }

  private view(heat:Heat,bib:string,run:Run):RunView{
    const views=run.attempts.map(a=>this.viewAttempt(heat,a,a.ordinal===run.active));
    const active=this.activeAttempt(run);
    const activeView=views.find(v=>v.ordinal===active.ordinal)!;
    const gates=this.changes.gatesFor(heat.id,active.layout);
    const complete=active.marks.length===gates.length;
    const status:RunStatus=active.ruling?terminalStatus(active,gates):
      complete?"awaiting_review":active.marks.length?"on_course":"waiting";
    const retained=active.disposition?.decision==="retain";
    const change=active.layout!==ORIGINAL_LAYOUT?active.layout:
      active.disposition?.change??null;
    return {
      heat:heat.id,bib,status,marks:[...active.marks],ruling:active.ruling,
      elapsed:complete?active.marks.at(-1)!.at-active.marks[0].at:null,
      nextGate:status==="finished"||active.ruling?null:gates[active.marks.length]?.id??null,
      remaining:Math.max(0,gates.length-active.marks.length),
      attempt:active.ordinal,layout:active.layout,retained,change,attempts:views
    };
  }

  private emptyView(heat:Heat,bib:string):RunView{
    const gates=heat.gates;
    const base:AttemptView={
      ordinal:1,layout:ORIGINAL_LAYOUT,status:"waiting",marks:[],ruling:null,disposition:null,
      elapsed:null,nextGate:gates[0].id,remaining:gates.length,startedAt:null,counted:true
    };
    return {heat:heat.id,bib,status:"waiting",marks:[],ruling:null,elapsed:null,
      nextGate:gates[0].id,remaining:gates.length,attempt:1,layout:ORIGINAL_LAYOUT,
      retained:false,change:null,attempts:[base]};
  }

  for(heatId:string,bib:string):RunView{
    const heat=this.course.heat(heatId);
    this.course.admit(heatId,bib,0);
    const run=this.runs.get(runKey(heat,bib));
    return run?this.view(heat,bib,run):this.emptyView(heat,bib);
  }

  /** 某轮全部报名选手的当前尝试视图（排序与报名一致）。 */
  all(heatId:string){
    const heat=this.course.heat(heatId);
    return this.course.skiers().filter(skier=>skier.allowed.has(heat.id))
      .map(skier=>this.for(heat.id,skier.bib));
  }

  /** 某轮全部尝试（含被重跑替换归档的原尝试），供门点观测与证据汇总。 */
  allAttempts(heatId:string):Array<{bib:string;view:AttemptView}> {
    const heat=this.course.heat(heatId);
    const rows=[];
    for(const skier of this.course.skiers()){
      if(!skier.allowed.has(heat.id)) continue;
      const run=this.runs.get(runKey(heat,skier.bib));
      if(!run) continue;
      for(const a of run.attempts){
        rows.push({bib:skier.bib,view:this.viewAttempt(heat,a,a.ordinal===run.active)});
      }
    }
    return rows;
  }

  next(heatId:string){
    const expected=new Map<string,string[]>();
    for(const run of this.all(heatId)){
      if(run.nextGate){
        const bids=expected.get(run.nextGate)??[];
        bids.push(run.bib);
        expected.set(run.nextGate,bids);
      }
    }
    return this.course.heat(heatId).gates.map(gate=>({id:gate.id,label:gate.label,bibs:expected.get(gate.id)??[]}));
  }
}
