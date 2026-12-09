import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {Course} from "../src/race/course.js";
import {FrameReader} from "../src/format/frames.js";
import {event} from "../src/format/records.js";
import {Meet} from "../src/race/meet.js";
import {ChangeBook} from "../src/race/change.js";
import {heatResults,overall} from "../src/race/standings.js";
import {summary,runFile} from "../src/office/audit.js";
import {changeReport,changeRegistry} from "../src/office/change.js";
import {stationReport,stationLayouts} from "../src/office/stations.js";
import {certify,verify} from "../src/office/notice.js";
import {loadChangeBook,loadCourse,replay} from "../src/intake/replay.js";
import {extract} from "../src/intake/proof.js";
import {blank,clock,file,inFolder,pulse,selection,slope,tape,verdict} from "./fixture.js";

const exec=promisify(execFile);
const cliPath=fileURLToPath(new URL("../src/cli.js",import.meta.url));

/** 改设演练登记：首轮蓝门换位为红门（新关卡编号 Red），同一通知也适用次轮。 */
function movedChange(id="CHG-MOVE-1"){
  return {
    id,
    title:"水晶坡蓝门换位改布通知",
    heats:["First","Second"],
    effectiveGate:"Red",
    receivedAt:4000,
    effectiveAt:4500,
    gates:[
      {id:"Start",label:"起点",minimum:0,maximum:0},
      {id:"Red",label:"换位红门",minimum:100,maximum:9000},
      {id:"Finish",label:"终点",minimum:100,maximum:9000}
    ],
    devices:[
      {id:"Laser",gates:["Start","Red","Finish"]},
      {id:"Backup",gates:["Red","Finish"]}
    ]
  };
}

function changeVerdict(seq:number,bib:string,decision:string,change:string,
  heat="First",device="Jury",reason="按改设规则处置"){
  return {channel:2,record:{kind:"verdict",device,seq,heat,bib,decision,reason,change}};
}

/**
 * 完整改设演练（与题述场景对应）：
 * A12 在通知前已按旧蓝门路线完赛并确认；
 * B21 通知前只有 Start，裁判发 rerun，原尝试归档，重跑走 Red 新路线并确认，
 *   本轮成绩采用第 2 次尝试；
 * C31 通知前只有 Start，裁判发 retain 确认按原布置完成，随后补旧蓝门/终点并 clear；
 * 次轮（后出发组）A12/B21 全部走 Red 新布置。
 */
function changeRows(){
  return [
    clock(1),
    pulse(2,"A12","Start",1500),pulse(3,"A12","Blue",2000),pulse(4,"A12","Finish",2700),
    verdict(1,"A12","clear"),
    pulse(5,"B21","Start",3100),
    pulse(6,"C31","Start",3300),
    clock(1,"First","Backup",0,40_000,0),
    changeVerdict(2,"B21","rerun","CHG-MOVE-1","First","Jury","改设生效，安排重跑"),
    changeVerdict(1,"C31","retain","CHG-MOVE-1","First","Chief","原布置仍可完成，裁判确认保留"),
    pulse(7,"B21","Start",5000),pulse(8,"B21","Red",5600),pulse(9,"B21","Finish",6300),
    verdict(3,"B21","clear"),
    pulse(2,"C31","Blue",4500,"First","Backup"),pulse(3,"C31","Finish",5200,"First","Backup"),
    verdict(2,"C31","clear","First","Chief"),
    clock(10,"Second","Laser",14_900,40_000,100),
    pulse(11,"A12","Start",15100,"Second"),pulse(12,"A12","Red",15700,"Second"),pulse(13,"A12","Finish",16600,"Second"),
    verdict(4,"A12","clear","Second"),
    pulse(14,"B21","Start",17100,"Second"),pulse(15,"B21","Red",17600,"Second"),pulse(16,"B21","Finish",18500,"Second"),
    verdict(5,"B21","clear","Second")
  ];
}

function state(rows=changeRows(),rawChange:unknown=movedChange(),course:Course=blank()){
  const book=new ChangeBook(course,rawChange);
  const meet=new Meet(course,book);
  const reader=new FrameReader();
  reader.push(tape(rows),frame=>meet.apply(event(frame)));
  reader.finish();
  return {meet,book,course};
}

test("改设保留与重跑各自按真实路线核对，查询标明本轮采用哪次尝试",()=>{
  const {meet}=state();
  const first=heatResults(meet,"First");
  assert.equal(first.complete,true);
  assert.deepEqual(first.ranking.map(r=>[r.bib,r.time,r.rank,r.attempt,r.layout,r.retained]),[
    ["A12",1200,1,1,"original",false],
    ["B21",1300,2,2,"CHG-MOVE-1",false],
    ["C31",1900,3,1,"original",true]
  ]);

  const b21=meet.attempts.for("First","B21");
  assert.equal(b21.attempts.length,2);
  assert.deepEqual(b21.attempts.map(a=>[a.ordinal,a.layout,a.status,a.counted]),[
    [1,"original","rerun",false],
    [2,"CHG-MOVE-1","finished",true]
  ]);
  assert.equal(b21.attempts[0].marks.length,1);
  assert.equal(b21.attempts[0].marks[0].gate,"Start");
  assert.equal(b21.attempts[0].disposition?.decision,"rerun");
  assert.equal(b21.ruling?.decision,"clear");
  assert.equal(b21.attempt,2);
  assert.equal(b21.change,"CHG-MOVE-1");

  const c31=meet.attempts.for("First","C31");
  assert.equal(c31.attempt,1);
  assert.equal(c31.retained,true);
  assert.equal(c31.change,"CHG-MOVE-1");
  assert.equal(c31.attempts[0].disposition?.decision,"retain");
  assert.equal(c31.ruling?.official,"Chief");

  const all=overall(meet);
  assert.deepEqual(all.ranking.map(r=>[r.bib,r.time,r.rank,r.firstUsed?.attempt,r.secondUsed?.attempt]),[
    ["A12",2700,1,1,1],
    ["B21",2700,1,2,1]
  ]);
  assert.deepEqual(all.other.map(r=>[r.bib,r.status]),[["C31","not_entered"]]);
  assert.deepEqual(all.blockers,[]);
});

test("改设报告登记实际生效位置并按规则分类受影响尝试",()=>{
  const {meet,book}=state();
  const replayLike={meet,changes:book,failure:null,bytes:0} as unknown as Parameters<typeof changeReport>[0];
  const report=changeReport(replayLike);
  assert.equal(report.changes.length,1);
  const first=report.changes[0].targets.find(t=>t.heat==="First")!;
  assert.deepEqual(first.queue.unaffectedFinished,["A12"]);
  assert.deepEqual(first.queue.rerunConfirmed,["B21"]);
  assert.deepEqual(first.queue.retained,["C31"]);
  assert.deepEqual(first.queue.rerunPending,[]);
  assert.equal(first.observedEffective?.gate,"Red");
  assert.equal(first.observedEffective?.at,5600);
  assert.ok(first.observedEffective?.proofFrom>=0);
  const second=report.changes[0].targets.find(t=>t.heat==="Second")!;
  assert.deepEqual(second.queue.newLayout,["A12","B21"]);
  assert.equal(second.observedEffective?.at,15800);
  const registry=changeRegistry(book);
  assert.equal(registry.changes[0].effectiveGate,"Red");
  assert.ok(registry.digest.length===64);
});

test("改设通知重发幂等，同编号不同布置按冲突拒绝",()=>{
  const course=blank();
  const raw=movedChange();
  const book=new ChangeBook(course);
  assert.deepEqual(book.registerDocument(raw).map(r=>r.state),["accepted"]);
  assert.deepEqual(book.register(raw).state,"repeat");
  assert.deepEqual(book.registerDocument([raw,raw]).map(r=>r.state),["repeat","repeat"]);
  const registryBook=new ChangeBook(course,{schema:1,changes:[raw]});
  assert.equal(registryBook.list().length,1);
  const conflicting=movedChange();
  conflicting.gates[1]={id:"Red",label:"换位红门",minimum:500,maximum:9000};
  assert.throws(()=>book.register(conflicting),{code:"change_conflict"});
  const badTarget=movedChange();
  (badTarget as {heats:string[]}).heats=["First","Third"];
  assert.throws(()=>new ChangeBook(course,badTarget),{code:"heat_unknown"});
});

test("来件中旧处置记录重发只算重复，不新增尝试",()=>{
  const rows=changeRows();
  const rerunVerdict=rows[8]!; // B21 的 rerun 裁定帧（Jury seq2）
  const {meet}=state([...rows,rerunVerdict]);
  const b21=meet.attempts.for("First","B21");
  assert.equal(b21.attempts.length,2);
  assert.equal(meet.history().filter(row=>row.state==="repeat").length,1);
  assert.equal(meet.history().at(-1)?.state,"repeat");
});

test("重跑的新路线拒绝旧门点，且失败序号不被消耗",()=>{
  const course=blank();
  const book=new ChangeBook(course,movedChange());
  const meet=new Meet(course,book);
  const rows=[
    clock(1),
    pulse(2,"B21","Start",3100),
    changeVerdict(1,"B21","rerun","CHG-MOVE-1"),
    pulse(3,"B21","Start",5000),
    pulse(4,"B21","Blue",5600)
  ];
  const reader=new FrameReader();
  assert.throws(()=>{
    reader.push(tape(rows),frame=>meet.apply(event(frame)));
    reader.finish();
  },{code:"gate_sequence"});
  assert.equal(meet.devices().find(d=>d.id==="Laser")?.last,3);
  // 同一序号 4 改报新路线门点 Red 后被接受，重跑尝试继续推进。
  const good=new FrameReader();
  good.push(tape([pulse(4,"B21","Red",5600)]),frame=>meet.apply(event(frame)));
  good.finish();
  const run=meet.attempts.for("First","B21");
  assert.equal(run.attempts[1].marks.at(-1)?.gate,"Red");
});

test("送达后才出发的尝试不能套用原布置保留例外",()=>{
  const course=blank();
  const book=new ChangeBook(course,movedChange());
  const meet=new Meet(course,book);
  const rows=[clock(1),pulse(2,"B21","Start",5000),
    changeVerdict(1,"B21","retain","CHG-MOVE-1")];
  const reader=new FrameReader();
  assert.throws(()=>reader.push(tape(rows),frame=>meet.apply(event(frame))),{code:"retain_layout"});
});

test("门点观测按布置分组，设备窗口跨尝试汇总",()=>{
  const {meet,book}=state();
  const replayLike={meet,changes:book,failure:null} as unknown as Parameters<typeof stationReport>[0];
  const rows=stationReport(replayLike,"First");
  const red=rows.find(row=>row.gate==="Red")!;
  assert.equal(red.recorded,1); // 仅 B21 重跑的新路线 Red
  const blue=rows.find(row=>row.gate==="Blue")!;
  assert.equal(blue.recorded,2); // A12 旧 Blue + C31 保留后旧 Blue
  const blueLayouts=Object.fromEntries(blue.byLayout.map(g=>[g.layout,g.recorded]));
  assert.equal(blueLayouts.original,2);
  const redLayouts=Object.fromEntries(red.byLayout.map(g=>[g.layout,g.recorded]));
  assert.equal(redLayouts["CHG-MOVE-1"],1);
  const grouped=stationLayouts(replayLike,"First");
  assert.deepEqual(grouped.layouts.map(l=>l.layout),["original","CHG-MOVE-1"]);
});

test("不同分块结果一致，公告绑定改设摘要并可回读，证据覆盖全部尝试",()=>inFolder(async dir=>{
  const coursePath=await file(dir,"course.json",JSON.stringify(slope()));
  const changePath=await file(dir,"change.json",JSON.stringify(movedChange()));
  const tapePath=await file(dir,"change.ski",tape(changeRows()));
  const loadedCourse=await loadCourse(coursePath);
  const bookSmall=await loadChangeBook(changePath,loadedCourse);
  const bookLarge=await loadChangeBook(changePath,loadedCourse);
  const small=await replay(tapePath,loadedCourse,1,false,bookSmall??undefined);
  const large=await replay(tapePath,loadedCourse,4096,false,bookLarge??undefined);
  assert.deepEqual(summary(small),summary(large));
  const notice=certify(small,selection);
  assert.equal(notice.changes,bookSmall!.digest);
  assert.equal(verify(small,notice).published,2);
  const firstNotice=certify(small,{...selection,heat:"First"});
  assert.equal(verify(small,firstNotice).published,3);

  const timeline=runFile(small,"First","B21");
  assert.equal(timeline.attempts.length,2);
  assert.equal(timeline.attempts[0].track.length,1);
  assert.equal(timeline.attempts[1].track.length,3);
  const evidence=await extract(tapePath,small,timeline.evidence);
  assert.equal(evidence.length,7);
  assert.ok(evidence.every(row=>row.receiptStatus==="accepted"));

  // 公告绑定改设摘要：换一份改设登记（摘要不同）即拒绝回读。
  const mismatchedChange=structuredClone(notice);
  mismatchedChange.changes="0".repeat(64);
  assert.throws(()=>verify(small,mismatchedChange),{code:"notice_change"});
  const extraBook=new ChangeBook(loadedCourse,movedChange());
  extraBook.register(movedChange("CHG-EXTRA"));
  assert.notEqual(extraBook.digest,bookSmall!.digest);
  assert.equal(heatResults(small.meet,"First").ranking.length,3);

  // 真实 CLI：change 登记、ranking 标明尝试、attempts 明细、notice+verify 全链路。
  const registryCli=await exec(process.execPath,[cliPath,"change","--course",coursePath,
    "--change",changePath]);
  assert.equal(JSON.parse(registryCli.stdout).changes[0].id,"CHG-MOVE-1");
  const registryOut=join(dir,"change-registry.json");
  const regWrite=await exec(process.execPath,[cliPath,"change","--course",coursePath,
    "--change",changePath,"--output",registryOut]);
  const regWritten=JSON.parse(await readFile(registryOut,"utf8"));
  assert.equal(regWritten.changes[0].id,"CHG-MOVE-1");
  assert.equal(JSON.parse(regWrite.stdout).changes,1);
  const changeCli=await exec(process.execPath,[cliPath,"change","--course",coursePath,
    "--change",changePath,"--input",tapePath,"--chunk","11"]);
  const changeOut=JSON.parse(changeCli.stdout);
  assert.equal(changeOut.changes[0].targets[0].queue.rerunConfirmed[0],"B21");
  const rankingCli=await exec(process.execPath,[cliPath,"ranking","--course",coursePath,
    "--input",tapePath,"--change",changePath,"--heat","First"]);
  const rankingOut=JSON.parse(rankingCli.stdout);
  assert.deepEqual(rankingOut.ranking.map((r:{bib:string;attempt:number})=>[r.bib,r.attempt]),
    [["A12",1],["B21",2],["C31",1]]);
  const attemptsCli=await exec(process.execPath,[cliPath,"attempts","--course",coursePath,
    "--input",tapePath,"--change",changePath,"--heat","First","--bib","B21"]);
  const attemptsOut=JSON.parse(attemptsCli.stdout);
  assert.equal(attemptsOut.run.attempt,2);
  assert.equal(attemptsOut.attempts.length,2);
  const noticePath=join(dir,"notice.json");
  await exec(process.execPath,[cliPath,"notice","--course",coursePath,"--input",tapePath,
    "--change",changePath,"--reference","改设演练公告","--output",noticePath]);
  const verified=await exec(process.execPath,[cliPath,"verify","--course",coursePath,
    "--input",tapePath,"--change",changePath,"--notice",noticePath]);
  assert.equal(JSON.parse(verified.stdout).published,2);

  const boardPath=join(dir,"board-first.html");
  await exec(process.execPath,[cliPath,"board","--course",coursePath,"--input",tapePath,
    "--change",changePath,"--heat","First","--reference","改设演练公示","--output",boardPath]);
  const html=await readFile(boardPath,"utf8");
  assert.ok(html.includes("本轮采用尝试"));
  assert.ok(html.includes("第 2 次·改设路线"));
  assert.ok(html.includes("原布置·裁判确认保留"));
}));
