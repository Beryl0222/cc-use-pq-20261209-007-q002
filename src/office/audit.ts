import {type Replayed} from "../intake/replay.js";
import {type Receipt,requireThat} from "../format/frames.js";
import {integer,order,unique} from "../format/records.js";
import {splitTimes} from "../race/standings.js";

export function summary(replay:Replayed){
  const {meet,bytes,through,peakPayload,sha256,failure,changes}=replay;
  const received=meet.history();
  return {meet:meet.course.meet,input:{bytes,through,peakPayload,sha256,failure},
    received:received.length,repeated:received.filter(row=>row.state==="repeat").length,
    changes:{digest:changes.digest,registered:changes.list().length,
      ids:changes.list().map(change=>change.id)},
    devices:meet.devices(),heats:meet.course.heats.map(h=>{
      const counts:Record<string,number>={};
      for(const run of meet.attempts.all(h.id)){
        counts[run.status]=(counts[run.status]??0)+1;
      }
      return {heat:h.id,counts};
    })};
}

export function runFile(replay:Replayed,heat:string,bib:string){
  const value=replay.meet.attempts.for(heat,bib);
  const track=splitTimes(value);
  const attemptFiles=value.attempts.map(view=>({
    ...view,
    summary:{ordinal:view.ordinal,layout:view.layout,status:view.status,elapsed:view.elapsed,
      decision:view.ruling?.decision??view.disposition?.decision??null,
      official:view.ruling?.official??view.disposition?.official??null,
      change:view.disposition?.change??(view.layout==="original"?null:view.layout),
      counted:view.counted},
    track:splitTimes(view)
  }));
  const evidenceItems=track.flatMap(row=>[row.origin,row.calibration]);
  for(const attempt of value.attempts){
    for(const row of splitTimes(attempt)) evidenceItems.push(row.origin,row.calibration);
    if(attempt.ruling) evidenceItems.push(attempt.ruling.proof);
    if(attempt.disposition) evidenceItems.push(attempt.disposition.proof);
  }
  const evidence=uniqueEvidence(evidenceItems);
  const {marks,...rest}=value;
  return {run:rest,track,attempts:attemptFiles,evidence,marks};
}

function uniqueEvidence(items:Receipt[]){
  const index=new Map<number,Receipt>();
  for(const receipt of items) index.set(receipt.from,receipt);
  return [...index.values()].sort((a,b)=>a.from-b.from);
}

export function reviewQueue(replay:Replayed,heat:string){
  const runs=replay.meet.attempts.all(heat);
  const waiting=[];
  const judges=[];
  for(const run of runs){
    switch(run.status){
      case "waiting":
        waiting.push(run.bib);
        break;
      case "on_course":
        waiting.push(run.bib);
        break;
      case "awaiting_review":
        judges.push({bib:run.bib,elapsed:run.elapsed,finish:run.marks.at(-1)!.proof});
        break;
    }
  }
  return {heat,waiting,judges,stations:replay.meet.attempts.next(heat)};
}

export function receiptPage(replay:Replayed,after:number,limit:number,device?:string){
  const begin=integer(after,0,replay.bytes);
  const maximum=integer(limit,1,200);
  const rows=replay.meet.history();
  let lo=0;
  let hi=rows.length;
  while(lo<hi){
    const mid=Math.floor((lo+hi)/2);
    if(rows[mid].proof.from<begin) lo=mid+1;
    else hi=mid;
  }
  const selected=[];
  let left=lo;
  for(;left<rows.length&&selected.length<maximum;left++){
    const item=rows[left];
    if(!device||device===item.device) selected.push(item);
  }
  return {items:selected,next:left<rows.length?rows[left].proof.from:null};
}

export function compare(first:Replayed,second:Replayed){
  requireThat(first.meet.course.digest===second.meet.course.digest,"comparison_course",0,"比较的来件须采用同一份登记");
  requireThat(first.changes.digest===second.changes.digest,"comparison_change",0,"比较的来件须采用同一份改设登记");
  requireThat(!first.failure&&!second.failure,"comparison_input",0,"只能比较有完整收件记录的文件");
  const identity=(row:{device:string;seq:number})=>row.device+"/"+row.seq;
  const indexed=(source:Replayed)=>unique(source.meet.history().filter(x=>x.state==="accepted"),identity,"comparison_identity");
  const a=indexed(first);
  const b=indexed(second);
  const items=[];
  for(const id of [...new Set([...a.keys(),...b.keys()])].sort(order)){
    const one=a.get(id);
    const two=b.get(id);
    if(!one||!two){
      items.push({id,change:one?"missing":"added",first:one?.proof??null,second:two?.proof??null});
    }else if(one.proof.channel!==two.proof.channel||one.proof.sha256!==two.proof.sha256){
      items.push({id,change:"different",first:one.proof,second:two.proof});
    }
  }
  return {first:first.sha256,second:second.sha256,items};
}
