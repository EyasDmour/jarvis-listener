// tests/agy/bridge.test.ts
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MistakeCooldown } from "../../src/agy/cooldown.js";
import { AgyBridge, parseDecisionJson } from "../../src/agy/bridge.js";

describe("MistakeCooldown and AgyBridge", () => {
  it("suppresses repeated mistake flags on the same topic within 3 minutes", () => {
    const cd = new MistakeCooldown(180_000);
    expect(cd.shouldAllow("LDAP auth", 1_000)).toBe(true);
    expect(cd.shouldAllow("ldap-auth", 60_000)).toBe(false);
    expect(cd.shouldAllow("docuware-api", 60_000)).toBe(true);
    expect(cd.shouldAllow("ldap-auth", 182_000)).toBe(true);
  });

  it("parses strict JarvisDecision JSON and defaults malformed output safely to noop", () => {
    const ok = parseDecisionJson('{"kind":"mistake_flag","replyInChat":"WayBill excludes LDAP.","topicKey":"ldap","kbBullet":null,"modeChange":"serious"}');
    expect(ok.kind).toBe("mistake_flag");
    expect(ok.modeChange).toBe("serious");
    expect(parseDecisionJson("not json at all").kind).toBe("noop");
  });

  it("handles split NDJSON chunks, persists pinned conversationId, and respawns after crash", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-agy-"));
    const sessionFile = path.join(tmp, "agy-session.json");
    const mockScript = `
      const rl = require("readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        const msg = JSON.stringify({ conversationId: "conv-pin-1", text: JSON.stringify({ kind: "answer", replyInChat: "Ready", kbBullet: null }) });
        process.stdout.write(msg.slice(0, 20));
        setTimeout(() => process.stdout.write(msg.slice(20) + "\\n"), 20);
      });
    `;
    const compactSpy = vi.fn(async () => {});
    const bridge = new AgyBridge({
      agyBinary: process.execPath,
      customArgs: ["-e", mockScript],
      sessionFile,
      policyFile: path.join(tmp, "policy.json"),
      cwd: tmp,
      onCompact: compactSpy,
    });
    await bridge.startSession({
      slug: "waybill",
      domain: "university",
      kbFiles: [],
      repoPath: tmp,
      allowedDiscordChannels: [],
    });
    const r = await bridge.sendTurn({ type: "COMMAND", speakerId: "u1", isOwner: true, content: "status?" });
    expect(r.replyInChat).toBe("Ready");
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf8")).conversationId).toBe("conv-pin-1");
    bridge.simulateCrashForTest();
    const r2 = await bridge.sendTurn({ type: "COMMAND", speakerId: "u1", isOwner: true, content: "still alive?" });
    expect(r2.replyInChat).toBe("Ready");
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf8")).conversationId).toBe("conv-pin-1");
    await bridge.closeAndCompact("finish");
    expect(compactSpy).toHaveBeenCalledWith("conv-pin-1");
  });
});

const project = {slug:"waybill",domain:"university",repoPath:"/tmp/example",allowedDiscordChannels:[],kbFiles:[]};
it("uses real init/result envelopes, queues turns, scopes authority, rolls and writes a private note", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-real-"));
  fs.mkdirSync(path.join(cwd,"inbox"));
  fs.mkdirSync(path.join(cwd,"scripts"));
  fs.writeFileSync(path.join(cwd,"scripts/kb.sh"),'#!/bin/sh\ntest "$1" = check\n',{mode:0o700});
  const onClean = vi.fn(async (_id:string)=>{});
  const onCompact = vi.fn(async (_id:string)=>{});
  const script = `
    const fs = require("fs");
    const id = fs.existsSync("counter") ? "pin-two" : "pin-one";
    fs.writeFileSync("counter",id);
    console.log(JSON.stringify({event:"init",conversation_id:id}));
    require("readline").createInterface({input:process.stdin}).on("line",line=>{
      const x=JSON.parse(line);
      if(x.event!=="user" || !x.message.content || x.message.role!=="user") process.exit(1);
      const p=JSON.parse(fs.readFileSync(process.env.JARVIS_POLICY_PATH,"utf8"));
      fs.appendFileSync("seen",JSON.stringify([p.phase,p.turnSpeakerId,p.isOwnerTurn])+"\\n");
      console.log("not json");
      console.log(JSON.stringify({event:"step_update",step_update:{text_delta:"ignore"}}));
      const response=JSON.stringify({kind:"answer",replyInChat:p.turnSpeakerId,kbBullet:"Decided on SQLite"});
      setTimeout(()=>console.log(JSON.stringify({event:"result",result:{conversation_id:id,status:"SUCCESS",response}})),10);
    });
  `;
  const bridge=new AgyBridge({cwd,kbPath:cwd,sessionFile:path.join(cwd,"session"),policyFile:path.join(cwd,"policy"),
    agyBinary:process.execPath,customArgs:["-e",script],onClean,onCompact,maxTurns:2});
  await bridge.startSession(project);
  const decisions=await Promise.all([
    bridge.sendTurn({type:"COMMAND",speakerId:"x",isOwner:true,content:"a"}),
    bridge.sendTurn({type:"TRANSCRIPT_CHUNK",speakerId:"x",isOwner:true,content:"b"}),
    bridge.sendTurn({type:"COMMAND",speakerId:"y",content:"c"}),
  ]);
  expect(decisions.map(r=>r.replyInChat)).toEqual(["x",null,"y"]);
  expect(onClean).toHaveBeenCalledWith("pin-one");
  const end=await bridge.closeAndCompact("summarize");
  expect(end.checkOk).toBe(true);
  expect(fs.readFileSync(end.notePath!,"utf8")).toContain("Decided on SQLite");
  expect(fs.readFileSync(path.join(cwd,"seen"),"utf8").trim().split("\n").map(x=>JSON.parse(x))).toEqual([
    ["live","x",true],["live",null,false],["live","y",false],["closing",null,false],
  ]);
  expect(onCompact).toHaveBeenCalledWith("pin-two");
  expect(fs.existsSync(path.join(cwd,"policy"))).toBe(false);
});

it("never treats non-JSON, unknown decision types or extra output as a command",()=>{
  for (const raw of ['{"kind":"answer","replyInChat":123}','{"kind":"shell","replyInChat":"x"}','{"kind":"answer","replyInChat":"x"} garbage'])
    expect(parseDecisionJson(raw).kind).toBe("noop");
});

it("retries a read-only interrupted turn once and retains the pin", async()=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-restart-"));
  const bridge=new AgyBridge({cwd,sessionFile:path.join(cwd,"pin"),policyFile:path.join(cwd,"policy"),
    agyBinary:process.execPath,onCompact:async()=>{},customArgs:["-e",`
      const fs=require("fs");
      console.log(JSON.stringify({event:"init",conversation_id:"same-id"}));
      require("readline").createInterface({input:process.stdin}).on("line",()=>{
        if(!fs.existsSync("failed")){fs.writeFileSync("failed","");process.exit(1)}
        console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:'{"kind":"noop","replyInChat":null,"kbBullet":"recovered"}'}}));
      });
    `]});
  await bridge.startSession(project);
  const d=await bridge.sendTurn({type:"TRANSCRIPT_CHUNK",content:"synthetic"});
  expect(d.kbBullet).toBe("recovered");
  await bridge.closeAndCompact("end");
});

it("recovers a damaged local state file without guessing a conversation to delete",async()=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-damaged-"));
  const sessionFile=path.join(cwd,"state");
  fs.writeFileSync(sessionFile,"{");
  const clean=vi.fn(async()=>{});
  const bridge=new AgyBridge({cwd,sessionFile,policyFile:path.join(cwd,"policy"),
    agyBinary:process.execPath,onCompact:async()=>{},onClean:clean,customArgs:["-e",`
      require("readline").createInterface({input:process.stdin}).on("line",()=>{
        console.log(JSON.stringify({conversationId:"new-id",text:'{"kind":"noop","replyInChat":null}'}));
      });
    `]});
  await bridge.startSession(project);
  await bridge.closeAndCompact("end");
  expect(JSON.parse(fs.readFileSync(sessionFile,"utf8")).conversationId).toBe("new-id");
  expect(clean).not.toHaveBeenCalled();
});

it("requests compaction before deleting backups and retries an idle-window skip on next join",async()=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-compact-"));
  const binary=path.join(cwd,"fake-agy");
  const id="af3b36a8-fc41-4501-a959-3d3b228ad213";
  fs.writeFileSync(binary,`#!/usr/bin/env node
    const fs=require("fs");
    if(process.argv[2]==="conversations"){
      fs.appendFileSync("calls",process.argv.slice(3).join(" ")+"\\n");
      if(process.argv.includes("--delete-backups")){console.error('Error: conversation "${id}" not found');process.exit(1)}
      console.error("Skipping 1 conversation(s) modified in the last 10m0s.");
    } else require("readline").createInterface({input:process.stdin}).on("line",()=>{
      console.log(JSON.stringify({conversationId:"${id}",text:'{"kind":"noop","replyInChat":null}'}));
    });
  `,{mode:0o700});
  const options={cwd,sessionFile:path.join(cwd,"session"),policyFile:path.join(cwd,"policy"),agyBinary:binary,customArgs:[]};
  const first=new AgyBridge(options);
  await first.startSession(project);
  await first.closeAndCompact("end");
  const second=new AgyBridge(options);
  await second.startSession(project);
  await second.closeAndCompact("end");
  const calls=fs.readFileSync(path.join(cwd,"calls"),"utf8").trim().split("\n");
  expect(calls).toEqual(Array(3).fill(["compact --yes "+id,"compact --yes --delete-backups "+id]).flat());
});
