import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {clock,file,inFolder,pulse,slope,tape,verdict} from "./fixture.js";

const run=promisify(execFile);

function movedChange(){
  return {
    id:"CHG-MOVE-1",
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

function rows(){
  return [
    clock(1),
    pulse(2,"A12","Start",1500),pulse(3,"A12","Blue",2000),pulse(4,"A12","Finish",2700),
    verdict(1,"A12","clear"),
    pulse(5,"B21","Start",3100),
    pulse(6,"C31","Start",3300),
    clock(1,"First","Backup",0,40_000,0),
    changeVerdict(2,"B21","rerun","CHG-MOVE-1"),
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

await inFolder(async dir=>{
  const course=await file(dir,"course.json",JSON.stringify(slope()));
  const change=await file(dir,"change.json",JSON.stringify(movedChange()));
  const input=await file(dir,"change.ski",tape(rows()));
  const base=["dist/src/cli.js"];
  const common=["--course",course,"--input",input,"--change",change];
  async function command(task:string,data:string[],chunk=11){
    const r=await run(process.execPath,[...base,task,...common,"--chunk",String(chunk),...data]);
    return JSON.parse(r.stdout);
  }

  const registryOnly=await run(process.execPath,[...base,"change","--course",course,"--change",change]);
  assert.equal(JSON.parse(registryOnly.stdout).changes[0].id,"CHG-MOVE-1");

  const registered=await command("change",[]);
  assert.equal(registered.changes[0].id,"CHG-MOVE-1");

  const report=await command("change",[]);
  const first=report.changes[0].targets.find((t:{heat:string})=>t.heat==="First");
  assert.deepEqual(first.queue.rerunConfirmed,["B21"]);
  assert.deepEqual(first.queue.retained,["C31"]);
  assert.deepEqual(first.queue.unaffectedFinished,["A12"]);
  assert.equal(first.observedEffective.gate,"Red");

  const ranking=await command("ranking",["--heat","First"],1);
  assert.deepEqual(ranking.ranking.map((r:{bib:string;attempt:number;retained:boolean})=>
    [r.bib,r.attempt,r.retained]),[["A12",1,false],["B21",2,false],["C31",1,true]]);

  const detail=await command("attempts",["--heat","First","--bib","B21"]);
  assert.equal(detail.run.attempt,2);
  assert.deepEqual(detail.attempts.map((a:{ordinal:number;layout:string;status:string})=>
    [a.ordinal,a.layout,a.status]),[[1,"original","rerun"],[2,"CHG-MOVE-1","finished"]]);

  const notice=join(dir,"change-notice.json");
  await run(process.execPath,[...base,"notice",...common,"--reference","改设演练公告",
    "--output",notice,"--chunk","11"]);
  const checked=await command("verify",["--notice",notice],1);
  assert.equal(checked.published,2);

  const board=await command("board",["--reference","改设演练公示","--output",join(dir,"board.html")]);
  assert.ok(board.digest.length===64);

  console.log(JSON.stringify({
    change:registered.changes[0].digest.slice(0,12),
    firstRanking:ranking.ranking.map((r:{bib:string;time:number;attempt:number})=>
      `${r.bib}#${r.attempt}=${r.time}`),
    b21Attempts:detail.attempts.length,
    noticePublished:checked.published,
    boardRows:board.rows
  },null,2));
});
