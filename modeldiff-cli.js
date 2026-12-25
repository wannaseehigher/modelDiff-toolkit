#!/usr/bin/env node
/**
 * modelDiff CLI — GitLab CI / 命令行版 Simulink 模型变更差分工具
 * 零第三方依赖（仅 Node.js 内置模块 + git），与 modelDiff-standalone.html 同源解析/差分算法。
 *
 * 用法示例：
 *   node modeldiff-cli.js --base v1.slx --compare v2.slx --out report.html --json diff.json --junit report.xml
 *   node modeldiff-cli.js --git --git-base $CI_MERGE_REQUEST_DIFF_BASE_SHA --git-head $CI_COMMIT_SHA --out report.html --fail-on-change
 */
"use strict";
const VERSION = "1.0.3";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

/* ==================== 1. ZIP 解包 ==================== */
function readZip(buf) {
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    // 无 EOCD 的流式 ZIP：直接顺序扫描本地头
    return readZipStreaming(buf);
  }
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP / .slx 文件");
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const loff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (name.endsWith("/") || loff + 30 > buf.length || buf.readUInt32LE(loff) !== 0x04034b50) continue;
    const lnlen = buf.readUInt16LE(loff + 26), lelen = buf.readUInt16LE(loff + 28);
    const dstart = loff + 30 + lnlen + lelen;
    try {
      const raw = buf.subarray(dstart, dstart + csize);
      const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
      if (data) files.set(name, data.toString("utf8"));
      else files.set(name, ""); // 不支持的压缩方式，记录为空并给出诊断
    } catch (e) { files.set(name, ""); }
  }
  return files;
}
function readZipStreaming(buf) {
  const files = new Map(); let p = 0;
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8), csize = buf.readUInt32LE(p + 18);
    const nlen = buf.readUInt16LE(p + 26), elen = buf.readUInt16LE(p + 28);
    const name = buf.toString("utf8", p + 30, p + 30 + nlen);
    const dstart = p + 30 + nlen + elen;
    if (!name.endsWith("/")) {
      try {
        const raw = buf.subarray(dstart, dstart + csize);
        files.set(name, (method === 0 ? raw : zlib.inflateRawSync(raw)).toString("utf8"));
      } catch (e) { files.set(name, ""); }
    }
    p = dstart + csize;
  }
  return files;
}

/* ==================== 2. 轻量 XML 解析（容错） ==================== */
function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => {
    if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">";
    if (e === "quot") return '"'; if (e === "apos") return "'";
    const code = e[0] === "#" ? (e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : NaN;
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });
}
function parseXml(text) {
  // 容错：修复未转义的裸 &，并与浏览器版保持一致
  const src = text.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;");
  const root = { local: "#document", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0; const n = src.length;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { stack[stack.length - 1].text += decodeEntities(src.slice(i)); break; }
    if (lt > i) stack[stack.length - 1].text += decodeEntities(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) { const e = src.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (src.startsWith("<![CDATA[", lt)) {
      const e = src.indexOf("]]>", lt + 9);
      stack[stack.length - 1].text += src.slice(lt + 9, e < 0 ? n : e);
      i = e < 0 ? n : e + 3; continue;
    }
    if (src.startsWith("<?", lt)) { const e = src.indexOf("?>", lt + 2); i = e < 0 ? n : e + 2; continue; }
    if (src.startsWith("<!", lt)) { const e = src.indexOf(">", lt + 2); i = e < 0 ? n : e + 1; continue; }
    if (src[lt + 1] === "/") {
      const gt = src.indexOf(">", lt + 2);
      const closeTag = src.slice(lt + 2, gt < 0 ? n : gt).trim().replace(/^.*:/, "");
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].local === closeTag) { stack.length = k; break; }
      }
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < n && src[j] !== ">" && src[j] !== "/" && !/\s/.test(src[j])) j++;
    const tag = src.slice(lt + 1, j);
    const attrs = {};
    while (j < n && src[j] !== ">" && src[j] !== "/") {
      while (j < n && /\s/.test(src[j])) j++;
      if (j >= n || src[j] === ">") break;
      let k = j; while (j < n && !/[\s=/>]/.test(src[j])) j++;
      const aname = src.slice(k, j);
      while (j < n && /\s/.test(src[j])) j++;
      let val = "";
      if (src[j] === "=") {
        j++; while (j < n && /\s/.test(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") {
          j++; const e = src.indexOf(q, j); val = src.slice(j, e < 0 ? n : e); j = e < 0 ? n : e + 1;
        } else {
          let e = j; while (e < n && !/[\s>]/.test(src[e])) e++;
          val = src.slice(j, e); j = e;
        }
      }
      if (aname) attrs[aname] = decodeEntities(val);
    }
    const selfClose = src[j] === "/";
    if (selfClose) j++;
    i = src[j] === ">" ? j + 1 : j;
    if (tag[0] === "/") { if (stack.length > 1) stack.pop(); continue; }
    const node = { local: tag.replace(/^.*:/, ""), attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0] || root;
}
const localName = el => (el.local || "").replace(/^.*:/, "");
function attr(el, name) {
  for (const k of Object.keys(el.attrs || {})) if (k === name || k.endsWith(":" + name)) return el.attrs[k];
  return null;
}
function directChildren(el, tag) { return (el.children || []).filter(c => localName(c) === tag); }
function directP(el) {
  const m = {};
  for (const c of directChildren(el, "P")) { const n = attr(c, "Name"); if (n) m[n] = (c.text || "").trim(); }
  return m;
}
function fmtPos(el) {
  const p = attr(el, "Position"); if (p) return p.replace(/\s+/g, " ").trim();
  return directP(el).Position || "";
}
function attrsFromTag(str) {
  const m = {}, re = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g; let x;
  while ((x = re.exec(str)) !== null) m[x[1]] = x[2];
  return m;
}
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* ==================== 3. .slx / .mdl 模型解析 ==================== */
function parseXmlNode(text){ return parseXml(text); }
function elLocal(el){ return (el.local||"").replace(/^.*:/,""); }
function elAttr(el,name){ for(const k of Object.keys(el.attrs||{})) if(k===name||k.endsWith(":"+name)) return el.attrs[k]; return null; }
function elChildren(el){ return el.children||[]; }
function elText(el){ return (el.text||"").trim(); }

function elAttrs(el){ return el.attrs||{}; }
/* ===== 共享 .slx / .mdl 解析核心（浏览器 / Node 双端同源） ===== */
/* 依赖两端各自提供的适配函数：parseXmlNode(text), elLocal(el), elAttr(el,name), elChildren(el), elText(el) */
const CONTAINER_TYPES=new Set(["SubSystem","Chart","ModelReference","SFunction","Stateflow","SFun","FunctionCall","TriggeredSubSystem","EnabledSubSystem","MaskSubsys","SubSystemExample"]);
// 仅布局/几何属性；字体与颜色属于外观变更，不应被 --ignore-layout 吞掉
const LAYOUT_PROPS=new Set(["Position","ZOrder","Position2","ObjectID","SID","PortRotation","TerminalsOn","SSID","labelPosition","midPoint","dataLimits","Points","Location","NamePlacement","BlockRotation","BlockMirror"]);
// 属性等价性：纯数值忽略 2 vs 2.0 / 浮点尾差 / 首尾空白，避免误报参数变更
function propsChanged(va, vb) {
  const s1 = String(va == null ? "" : va).trim(), s2 = String(vb == null ? "" : vb).trim();
  if (s1 === s2) return false;
  const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
  if (NUM.test(s1) && NUM.test(s2)) {
    const n1 = Number(s1), n2 = Number(s2);
    if (Number.isFinite(n1) && Number.isFinite(n2)) {
      const tol = Math.max(1e-9, Math.abs(n1) * 1e-12);
      return Math.abs(n1 - n2) > tol;
    }
  }
  return s1 !== s2;
}
const DEFAULT_TEMPLATE_TAGS=new Set(["BlockDefaults","BlockParameterDefaults","LineDefaults","AnnotationDefaults","SystemDefaults","MaskDefaults","MaskParameterDefaults","StateflowDefaults","ConfigManagerSettings","EditorSettings","SimulationSettings","ExternalMode","ModelReferenceSettings","ConcurrentExecutionSettings","ModelReferenceParameters","ModelInformation"]);
const XML_META_TAGS=new Set(["P","Object","Array","Cell","Port","PortCounts","PortProperties","InstanceData","Relationships","Relationship","Model","ModelInformation","Stateflow","machine","instance","target","Children","subviewS","subviews","src","dst","slide","eml","truthTable","props","array","data","type","unit","props","ConfigManagerSettings","EditorSettings","SimulationSettings","ExternalMode","ModelReferenceSettings","ConcurrentExecutionSettings","SystemDefaults","BlockDefaults","BlockParameterDefaults","LineDefaults","AnnotationDefaults","MaskDefaults","MaskParameterDefaults","StateflowDefaults","EngineSettings","ScheduleCore","ScheduleEditor","UserParameters","BlockParameters","Source","Destination","Description","Prompt","Value","Type","Display","MaskParameter","Mask","DialogControl","DialogControls","ArraySpec","Ports"]);
const XML_KNOWN_TAGS=new Set(["Block","BlockDiagram","Line","Branch","Annotation","State","Junction","Transition","state","junction","transition","Chart","chart","Label","Sfun","P","System","Object","Model","SlxFile","Port","ConfigurationParameters","SimulationSettings","ConfigSet","Mask","MaskParameter","InstanceData","Relationships","Relationship","Machine","machine","instance","eml","data"]);
const CFG_PARAM_RE=/^(Solver|StopTime|StartTime|FixedStep|MaxStep|Decimation|SampleTime|Target|SystemTargetFile|RTW|Optimization|DefaultParameterBehavior|SimulationMode|SolverType|SolverName|AbsTol|RelTol|InitialStep|EnableFixedStep|CodeGeneration)/i;

function makeModel(name){
  return {name,entities:new Map(),bySid:new Map(),roots:[],levels:new Map(),release:"",layout:"",
    diag:{mode:"",layout:"",release:"",fallback:false,unknownTags:new Set(),
      xmlBlocks:0,xmlObjects:0,parsedBlocks:0,parsedObjects:0,confidence:100}};
}
function addEntity(model,e){
  if(!e.id) return e;
  e.sid=e.sid||(e.props&&(e.props.SID||e.props.SSID||e.props.Id))||"";
  if(!model.entities.has(e.id)){
    model.entities.set(e.id,e);
    if(e.sid){ if(!model.bySid.has(e.sid)) model.bySid.set(e.sid,[]); model.bySid.get(e.sid).push(e); }
    if(!model.levels.has(e.parent)) model.levels.set(e.parent,[]);
    model.levels.get(e.parent).push(e);
    if(e.parent==="<root>") model.roots.push(e);
    if(e.category!=="config"){ model.diag.parsedObjects++; if(e.category==="block") model.diag.parsedBlocks++; }
  }
  return e;
}
function finalizeDiag(model){
  const d=model.diag;
  d.layout=model.layout||d.layout;
  d.release=model.release||d.release;
  const cov=d.xmlBlocks?Math.min(100,d.parsedBlocks/d.xmlBlocks*100):(d.xmlObjects?Math.min(100,d.parsedObjects/d.xmlObjects*100):100);
  let c=cov;
  if(d.fallback) c=Math.min(c,40);
  c=Math.max(0,Math.round(c-Math.min(20,d.unknownTags.size*2)));
  d.confidence=c;
  return model;
}
function diagSummary(model){
  const d=model.diag;
  const parts=["可信度 "+d.confidence+"%"];
  if(d.release) parts.push("MATLAB "+d.release);
  if(d.layout) parts.push("布局 "+d.layout);
  if(d.xmlBlocks) parts.push("Block "+d.parsedBlocks+"/"+d.xmlBlocks);
  if(d.unknownTags.size) parts.push("未识别标签 "+d.unknownTags.size+" 个");
  if(d.fallback) parts.push("正则回退");
  return parts.join(" · ");
}
function directP(el){
  const m={};
  for(const c of elChildren(el)){
    if(elLocal(c)==="P"){
      const n=elAttr(c,"Name");
      if(n) m[n]=elText(c);
    }
  }
  return m;
}
function fmtPos(el){
  const p=elAttr(el,"Position");
  if(p) return normPos(p)||p.replace(/\s+/g," ").trim();
  return directP(el).Position||"";
}
// 归一化坐标：支持 [x1, y1, x2, y2]（逗号/空格）与 Stateflow [x, y, w, h]
function normPos(s){
  if(!s) return "";
  const m=String(s).match(/\[?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\]?/);
  if(!m) return "";
  return "["+[m[1],m[2],m[3],m[4]].join(" ")+"]";
}
function normSfPos(s){
  if(!s) return "";
  const m=String(s).match(/\[?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*\]?/);
  if(!m) return "";
  return "["+m[1]+" "+m[2]+" "+(Number(m[1])+Number(m[3]))+" "+(Number(m[2])+Number(m[4]))+"]";
}
function attrsOf(el){
  const a={};
  for(const c of elChildren(el)) if(elLocal(c)==="P"){ const n=elAttr(c,"Name"); if(n) a[n]=elText(c); }
  return a;
}
function readMaskParams(el){
  const out={};
  for(const c of elChildren(el)){
    if(elLocal(c)!=="Mask") continue;
    for(const mc of elChildren(c)){
      if(elLocal(mc)==="MaskParameter"){
        const nm=elAttr(mc,"Name");
        if(nm){
          const v={};
          for(const pc of elChildren(mc)){
            const t=elLocal(pc);
            if(t==="P"){ const k=elAttr(pc,"Name"); if(k) v[k]=elText(pc); }
            else v[t]=elText(pc);
          }
          out["Mask."+nm]=v.Value!=null?v.Value:"";
        }
      }else if(elLocal(mc)==="P"){
        const k=elAttr(mc,"Name"); if(k&&/^Mask/i.test(k)) out[k]=elText(mc);
      }
    }
  }
  return out;
}
function makeCtx(files){
  return {files:files||new Map(),rels:new Map(),sidToPath:new Map(),chartBlocks:new Map(),
    sfStateNames:new Map(),allBlocks:new Map(),globalSid:new Map(),seenSystems:new Set(),lineKeys:new Set(),counter:{line:0,sf:0,block:0,cfg:0},
    source:"",cfgParams:new Map()};
}
function collectRels(files){
  const rels=new Map();
  for(const [name,text] of files){
    if(!/\.rels$/i.test(name)) continue;
    const root=parseXmlNode(text); if(!root) continue;
    const dir=name.includes("/")?name.slice(0,name.lastIndexOf("/")):"";
    const base=dir.replace(/\/(_rels)?$/,"");
    for(const c of elChildren(root)){
      if(elLocal(c)!=="Relationship") continue;
      const id=elAttr(c,"Id"), target=elAttr(c,"Target");
      if(!id||!target) continue;
      let p=target;
      if(!p.startsWith("/")){
        const prefix=base?base+"/":"";
        p=prefix+p;
      }else p=p.slice(1);
      // 规范化 ../
      const segs=[];
      for(const s of p.split("/")){ if(s==="..") segs.pop(); else if(s&&s!==".") segs.push(s); }
      rels.set(id,segs.join("/"));
      rels.set(id.toLowerCase(),segs.join("/"));
    }
  }
  return rels;
}
function detectRelease(files){
  for(const k of ["metadata/mwcoreProperties.xml","metadata/mwcorePropertiesReleaseInfo.xml","metadata/coreProperties.xml"]){
    const s=files.get(k); if(!s) continue;
    const m=s.match(/<(?:matlabRelease|release)\s*>\s*(R\d{4}[ab])\s*<\//i);
    if(m) return m[1].replace(/[ab]$/i,c=>c.toLowerCase());
  }
  return "";
}
function findSystemXml(ref,ctx){
  if(!ref) return null;
  const key=String(ref).replace(/\.xml$/i,"");
  const cands=[];
  const r1=ctx.rels.get(key)||ctx.rels.get(key.toLowerCase());
  if(r1) cands.push(r1);
  cands.push("simulink/systems/"+key+".xml",key+".xml",key);
  for(const c of cands){
    if(ctx.files.has(c)) return c;
  }
  for(const k of ctx.files.keys()){
    if(/\.xml$/i.test(k)&&k.split("/").pop().replace(/\.xml$/i,"")===key) return k;
  }
  return null;
}
function getSystemElement(text){
  const root=parseXmlNode(text);
  if(!root) return null;
  if(elLocal(root)==="System") return root;
  for(const c of elChildren(root)) if(elLocal(c)==="System") return c;
  return null;
}
function resolveLineEnd(raw,sidMap,ctx){
  const s=String(raw||"").trim();
  const m=s.match(/^(\d+)#/);
  if(m){
    if(sidMap.has(m[1])) return {sid:m[1],name:sidMap.get(m[1])};
    if(ctx&&ctx.globalSid.has(m[1])) return {sid:m[1],name:ctx.globalSid.get(m[1])};
  }
  return {sid:m?m[1]:"",name:s};
}
function collectBranchDsts(el,out){
  for(const c of elChildren(el)){
    const t=elLocal(c);
    if(t==="P"&&elAttr(c,"Name")==="Dst"){ const v=elText(c); if(v) out.push(v); }
    else if(t==="Branch") collectBranchDsts(c,out);
  }
}
function shortEndName(raw,parentPath){
  if(raw.startsWith(parentPath+"/")) return raw.slice(parentPath.length+1);
  const p2=parentPath.replace(/^<root>/,"");
  if(p2&&raw.startsWith(p2+"/")) return raw.slice(p2.length+1);
  return raw;
}
function addLineEntity(parentPath,srcRaw,dstRaw,sidMap,model,ctx,sourceLabel){
  const s=resolveLineEnd(srcRaw,sidMap,ctx), d=resolveLineEnd(dstRaw,sidMap,ctx);
  s.name=shortEndName(s.name,parentPath); d.name=shortEndName(d.name,parentPath);
  const key=(s.sid||s.name)+"->"+(d.sid||d.name);
  if(ctx.lineKeys.has(parentPath+"|"+key)) return;
  ctx.lineKeys.add(parentPath+"|"+key);
  const sid=s.sid||d.sid||"";
  const id=parentPath+"/Line|"+key+(sid?"#"+sid:"");
  const label=(s.name||"?")+" → "+(d.name||"?");
  addEntity(model,{id,parent:parentPath,path:parentPath+"/"+label,name:label,type:"Line",category:"line",
    props:{Source:s.name,Destination:d.name,SrcPort:srcRaw,DstPort:dstRaw,SID:sid},source:sourceLabel});
}
function parseLineEl(el,parentPath,sidMap,model,ctx,sourceLabel){
  const p=directP(el); const ea=elAttrs(el); for(const k in ea) if(!(k in p)) p[k]=ea[k];
  const srcRaw=p.Src||p.Source||"";
  const dsts=[];
  if(p.Dst||p.Destination) dsts.push(p.Dst||p.Destination);
  const branches=elChildren(el).filter(c=>elLocal(c)==="Branch");
  for(const b of branches) collectBranchDsts(b,dsts);
  if(srcRaw&&dsts.length){ for(const d of dsts) addLineEntity(parentPath,srcRaw,d,sidMap,model,ctx,sourceLabel); }
  else if(srcRaw) addLineEntity(parentPath,srcRaw,"",sidMap,model,ctx,sourceLabel);
  for(const b of branches){
    const bp=directP(b); const bea=elAttrs(b); for(const k in bea) if(!(k in bp)) bp[k]=bea[k];
    if(bp.Src){ if(bp.Dst) addLineEntity(parentPath,bp.Src,bp.Dst,sidMap,model,ctx,sourceLabel);
      else if(srcRaw) addLineEntity(parentPath,bp.Src,srcRaw,sidMap,model,ctx,sourceLabel); }
  }
}
function parseSfObject(el,parentPath,model,ctx,sourceLabel,sfKind){
  const tag=elLocal(el);
  const lower=tag.toLowerCase();
  const a={};
  for(const c of elChildren(el)) if(elLocal(c)==="P"){ const n=elAttr(c,"Name"); if(n) a[n]=elText(c); }
  const sid=elAttr(el,"SSID")||elAttr(el,"SID")||elAttr(el,"Id")||elAttr(el,"ID")||a.SSID||"";
  let nm=a.labelString||a.name||a.Name||elAttr(el,"Name")||(lower==="transition"?(a.Source||"")+"→"+(a.Destination||""):"SF_"+tag);
  nm=String(nm).split("\n")[0].slice(0,60).trim()||("SF_"+tag);
  const eid=parentPath+"/SF_"+lower+"|"+(sid||nm+"#"+(++ctx.counter.sf));
  const props={};
  for(const k in a) if(!["labelString","name","SSID","SID"].includes(k)) props[k]=a[k];
  if(a.labelString) props.Text=a.labelString;
  if(a.position) props.Position=normSfPos(a.position);
  if(lower==="transition"){
    const src=elChildren(el).find(c=>elLocal(c)==="src"), dst=elChildren(el).find(c=>elLocal(c)==="dst");
    const sp=src?attrsOf(src):{}, dp=dst?attrsOf(dst):{};
    const ss=sp.SSID||a.src||"", ds=dp.SSID||a.dst||"";
    props.Source=ctx.sfStateNames.get(ss)||ss;
    props.Destination=ctx.sfStateNames.get(ds)||ds;
    props.SourceSSID=ss; props.DestinationSSID=ds;
    if(a.condition) props.Label=a.condition;
  }
  if(lower==="state"&&sid) ctx.sfStateNames.set(sid,nm);
  for(const c of elChildren(el)){
    if(elLocal(c)==="eml"){
      const ep=directP(c);
      if(ep.script) props.Code=ep.script;
    }
  }
  const ent=addEntity(model,{id:eid,parent:parentPath,path:parentPath+"/"+nm,name:nm,type:tag,category:"stateflow",
    props,sid,source:sourceLabel});
  for(const c of elChildren(el)){
    const ct=elLocal(c).toLowerCase();
    if(ct==="children"){
      for(const gc of elChildren(c)) if(["state","junction","transition","label","chart","sfun"].includes(elLocal(gc).toLowerCase()))
        parseSfObject(gc,parentPath,model,ctx,sourceLabel,elLocal(gc).toLowerCase());
    }else if(["state","junction","transition","label","chart","sfun"].includes(ct)){
      parseSfObject(c,parentPath,model,ctx,sourceLabel,ct);
    }
  }
  return ent;
}
function parseBlockEl(c,parentPath,parentId,model,ctx,sourceLabel,systemFile){
    const a={}, p=directP(c);
    for(const k in p) a[k]=p[k];
    // 属性优先（真实 .slx 用属性形式）
    const ea=elAttrs(c); for(const k in ea) a[k]=ea[k];
    const name=a.Name||"", sid=a.SID||"", type=a.BlockType||p.BlockType||"Block";
    if(!name&&!sid) return null; // 跳过 BlockDefaults / BlockParameterDefaults 中的默认模板块
    const nm=name||("Block_"+(sid||(++ctx.counter.block)));
    const eid=parentPath+"/"+nm+"|"+sid;
    const props={BlockType:type,SID:sid,Position:fmtPos(c),Orientation:a.Orientation||p.Orientation||""};
    for(const k in p) if(!["Name","SID","BlockType","Position"].includes(k)) props[k]=p[k];
    const mp=readMaskParams(c); for(const k in mp) props[k]=mp[k];
    if(sid){ ctx.globalSid.set(sid,parentPath+"/"+nm); }
    const ent=addEntity(model,{id:eid,parent:parentPath,path:parentPath+"/"+nm,name:nm,type,category:"block",
      props,sid,source:sourceLabel});
    ctx.allBlocks.set(nm,ent.path);
    if(/Stateflow/i.test(type)||/^Chart$/i.test(type)) ctx.chartBlocks.set(nm,ent.path);
    for(const sc of elChildren(c)){
      const st=elLocal(sc);
      if(st==="System"){
        const ref=elAttr(sc,"Ref");
        if(ref){
          const member=findSystemXml(ref,ctx);
          if(member&&!ctx.seenSystems.has(member)){
            ctx.seenSystems.add(member);
            parseSystemEl(getSystemElement(ctx.files.get(member)||""),ent.path,eid,model,ctx,sourceLabel,member);
          }
        }else{
          parseSystemEl(sc,ent.path,eid,model,ctx,sourceLabel,systemFile);
        }
      }else if(st==="Block"){
        // 兼容简化测试样例：<Block> 内部直接嵌套子 <Block>
        parseBlockEl(sc,ent.path,eid,model,ctx,sourceLabel,systemFile);
      }else if(["Line","Branch","Annotation"].includes(st)){
        parseSystemEl(sc,ent.path,eid,model,ctx,sourceLabel,systemFile);
      }
    }

}
function parseSystemEl(el,parentPath,parentId,model,ctx,sourceLabel,systemFile){
  if(!el) return;
  const localSid=new Map();
  for(const c of elChildren(el)){
    if(elLocal(c)==="Block"){ const sa=elAttrs(c), sp2=directP(c), sn=sa.Name||sp2.Name, ss=sa.SID||sp2.SID; if(sn&&ss) localSid.set(ss,parentPath+"/"+sn); }
    const tag=elLocal(c);
    if(tag==="Block"){ parseBlockEl(c,parentPath,parentId,model,ctx,sourceLabel,systemFile); continue; }
    if(tag==="Line"||tag==="Branch"){
      parseLineEl(c,parentPath,localSid,model,ctx,sourceLabel);
      continue;
    }
    if(tag==="Annotation"){
      const p=directP(c), sid=elAttr(c,"SID")||p.SID||"";
      const text=elAttr(c,"Text")||p.Text||p.Name||elText(c);
      if(!text&&!fmtPos(c)) continue;
      const eid=parentPath+"/Annotation|"+(sid||text.slice(0,40)+"#"+(++ctx.counter.line));
      addEntity(model,{id:eid,parent:parentPath,path:parentPath+"/Annotation",name:text.slice(0,60)||"(注释)",
        type:"Annotation",category:"annotation",props:{Text:text,Position:fmtPos(c),SID:sid},sid,source:sourceLabel});
      continue;
    }
    if(["State","Junction","Transition","Chart","Label","Sfun","state","junction","transition","chart"].includes(tag)){
      parseSfObject(c,parentPath,model,ctx,sourceLabel,tag);
      continue;
    }
    if(DEFAULT_TEMPLATE_TAGS.has(tag)) continue;
    if(!XML_META_TAGS.has(tag)) ctx.unknown.add(tag);
    // 未知包装容器内仍可能有真实 System 或 Block，继续下钻
    if(tag!=="P") for(const sc of elChildren(c)){
      const st=elLocal(sc);
      if(["Block","Line","Branch","Annotation","System","state","transition","junction","State","Transition","Junction"].includes(st))
        parseSystemEl(sc,parentPath,parentId,model,ctx,sourceLabel,systemFile);
    }
  }
}
function parseConfigParams(text,model,sourceLabel,ctx){
  if(!text) return;
  const root=parseXmlNode(text); if(!root) return;
  const scan=(el)=>{
    for(const c of elChildren(el)){
      const t=elLocal(c);
      if(t==="P"){
        const n=elAttr(c,"Name"), v=elText(c);
        if(n&&CFG_PARAM_RE.test(n)){
          const eid="<config>/"+n;
          if(!model.entities.has(eid)) addEntity(model,{id:eid,parent:"<config>",path:"<config>/"+n,name:n,
            type:"Parameter",category:"config",props:{Value:v},source:sourceLabel});
        }
      }else if(!DEFAULT_TEMPLATE_TAGS.has(t)) scan(c);
    }
  };
  scan(root);
}
function parseStateflowPackage(files,model,ctx,sourceLabel){
  const machine=files.get("simulink/stateflow/machine.xml")||files.get("simulink/stateflow.xml");
  if(!machine) return;
  const root=parseXmlNode(machine); if(!root) return;
  const chartInstances=new Map();
  for(const c of elChildren(root)){
    const t=elLocal(c);
    if(t==="instance"){
      const p=directP(c), nm=p.name||"", ch=p.chart||"";
      if(ch) chartInstances.set(ch,nm);
    }
  }
  const chartRefs=[];
  const collectCharts=(el)=>{
    for(const c of elChildren(el)){
      const t=elLocal(c);
      if(t==="chart"&&elAttr(c,"Ref")) chartRefs.push({ref:elAttr(c,"Ref"),id:elAttr(c,"id")||""});
      else collectCharts(c);
    }
  };
  collectCharts(root);
  for(const entry of chartRefs){
    const key=entry.ref.replace(/\.xml$/i,"");
    let member="simulink/stateflow/"+(key.endsWith(".xml")?key:key+".xml");
    if(!files.has(member)){
      for(const k of files.keys()) if(/stateflow\/.*chart_.*\.xml$/i.test(k)&&k.includes(key)){ member=k; break; }
    }
    const xml=files.get(member); if(!xml) continue;
    const cro=parseXmlNode(xml); if(!cro) continue;
    const p=directP(cro);
    const cName=p.name||chartInstances.get(key.replace(/^chart_/,""))||chartInstances.get(entry.id)||key;
    const chartPath=ctx.chartBlocks.get(cName)||ctx.allBlocks.get(cName)||("<root>/"+cName);
    ctx.sfStateNames.clear();
    if(!ctx.chartBlocks.has(cName)&&!ctx.allBlocks.has(cName)){
      addEntity(model,{id:chartPath+"|Chart",parent:"<root>",path:chartPath,name:cName,type:"Chart",
        category:"stateflow",props:{BlockType:"Chart",SID:elAttr(cro,"id")||""},source:sourceLabel});
    }
    for(const c of elChildren(cro)){
      const t=elLocal(c);
      if(t==="Children"){ for(const gc of elChildren(c)) if(['state','junction','transition'].includes(elLocal(gc).toLowerCase())) parseSfObject(gc,chartPath,model,ctx,sourceLabel,elLocal(gc).toLowerCase()); }
      else if(t==="state"||t==="junction"||t==="transition") parseSfObject(c,chartPath,model,ctx,sourceLabel,t);
    }
  }
}
function parseModelPackage(files,name){
  const model=makeModel(name);
  const ctx=makeCtx(files);
  ctx.unknown=model.diag.unknownTags;
  ctx.source=name;
  model.diag.mode="slx";
  model.release=detectRelease(files);
  model.diag.release=model.release;
  ctx.rels=collectRels(files);
  // 统计真实 XML 中的对象总数，用于解析可信度
  let xmlBlocks=0,xmlObjects=0;
  for(const [k,v] of files){
    if(!/\.xml$/i.test(k)) continue;
    if(/stateflow\//i.test(k)||/stateflow\.xml$/i.test(k)){
      xmlObjects+=(v.match(/<(?:state|transition|junction)\b/gi)||[]).length;
      continue;
    }
    const clean=v.replace(/<(?:BlockDefaults|BlockParameterDefaults)\b[\s\S]*?<\/\1>/g,"");
    const b=(clean.match(/<Block\b[^>]*\bSID\s*=/g)||[]).length;
    xmlBlocks+=b;
    xmlObjects+=b+(clean.match(/<(?:Line|Branch|Annotation)\b/g)||[]).length;
  }
  model.diag.xmlBlocks=xmlBlocks;
  model.diag.xmlObjects=xmlObjects;
  const sysFiles=[...files.keys()].filter(k=>/^simulink\/systems\/.*\.xml$/i.test(k));
  const bd=files.get("simulink/blockdiagram.xml")||"";
  let rootXml="",rootEl=null,rootFile="";
  if(files.has("simulink/systems/system_root.xml")){
    rootFile="simulink/systems/system_root.xml";
    rootXml=files.get(rootFile);
    rootEl=getSystemElement(rootXml);
    model.layout="multi-file";
  }else if(bd){
    rootFile="simulink/blockdiagram.xml";
    rootXml=bd;
    const broot=parseXmlNode(bd);
    if(broot){
      const sysRef=(()=>{ const find=(el)=>{ for(const c of elChildren(el)){ if(elLocal(c)==="System"&&elAttr(c,"Ref")) return elAttr(c,"Ref");
        const r=find(c); if(r) return r; } return ""; }; return find(broot); })();
      if(sysRef){
        const member=findSystemXml(sysRef,ctx);
        if(member){ rootFile=member; rootXml=files.get(member); rootEl=getSystemElement(rootXml); model.layout="multi-file"; }
      }
      if(!rootEl){
        rootEl=(()=>{ const find=(el)=>{ for(const c of elChildren(el)){ if(elLocal(c)==="System"&&!elAttr(c,"Ref")) return c;
          const r=find(c); if(r) return r; } return null; }; return find(broot); })();
        model.layout=rootEl?"inline":"multi-file";
      }
    }
  }
  if(!rootEl&&bd){
    const findGraphRoot=(el)=>{
      for(const c of elChildren(el)){
        const t=elLocal(c);
        if(["Block","Line","Annotation","state","transition","junction"].includes(t)) return el;
        const r=findGraphRoot(c);
        if(r) return r;
      }
      return null;
    };
    rootEl=findGraphRoot(parseXmlNode(bd)||{children:[]});
    if(rootEl){ model.layout="inline"; }
  }
  if(!rootEl&&sysFiles.length){
    rootFile=sysFiles.sort((a,b)=>a.localeCompare(b))[0];
    rootEl=getSystemElement(files.get(rootFile)||"");
    model.layout="multi-file";
  }
  if(rootEl){
    ctx.seenSystems.add(rootFile);
    parseSystemEl(rootEl,"<root>","<root>",model,ctx,name,rootFile);
  }
  // 兼容简化测试样例：XML 顶层直接是 Block/Line/Annotation
  if(model.entities.size===0&&rootXml){
    for(const [k,v] of files){
      if(!/\.xml$/i.test(k)) continue;
      const r=parseXmlNode(v); if(!r) continue;
      parseSystemEl(r,"<root>","<root>",model,ctx,name,k);
      if(model.entities.size) break;
    }
  }
  parseStateflowPackage(files,model,ctx,name);
  parseConfigParams(files.get("simulink/configSet0.xml"),model,name,ctx);
  for(const [k,v] of files){
    if(/configSet\d*\.xml$/i.test(k)&&k!=="simulink/configSet0.xml") parseConfigParams(v,model,name,ctx);
  }
  if(rootXml) parseConfigParams(rootXml,model,name,ctx);
  if(model.entities.size===0) throw new Error("未能从 "+name+" 中解析出模型对象，请确认是有效的 .slx / .mdl 文件");
  return finalizeDiag(model);
}
function parseSlxFallback(text,model){
  model.diag.fallback=true;
  if(!model.diag.xmlObjects){
    model.diag.xmlBlocks=(text.match(/<Block\b/g)||[]).length;
    model.diag.xmlObjects=(text.match(/<(?:Block|Line|Branch|Annotation|State|Junction|Transition)\b/gi)||[]).length;
  }
  const ctx=makeCtx(new Map()); ctx.unknown=model.diag.unknownTags; ctx.source=model.name;
  const re=/<(Block|Line|Annotation|State|Transition|Junction)\b([^>]*)>/g; let m;
  while((m=re.exec(text))!==null){
    const tag=m[1], a=attrsFromTag(m[2]);
    const name=a.Name||a.Text||tag, sid=a.SID||a.Id||"";
    const eid="<root>/"+name+"|"+sid;
    addEntity(model,{id:eid,parent:"<root>",path:"<root>/"+name,name,type:a.BlockType||tag,
      category:tag==="Line"?"line":tag==="Annotation"?"annotation":["State","Transition","Junction"].includes(tag)?"stateflow":"block",
      props:Object.assign({},a),sid,source:"fallback"});
  }
  return finalizeDiag(model);
}
// 兼容旧接口：解析单个 XML 字符串（用于单 XML 样例与回退）
function parseSlxXml(text,model,sourceLabel){
  const root=parseXmlNode(text);
  if(!root){ return parseSlxFallback(text,model); }
  const ctx=makeCtx(new Map()); ctx.unknown=model.diag.unknownTags; ctx.source=sourceLabel||model.name;
  model.diag.xmlBlocks=(text.match(/<Block\b[^>]*\bSID\s*=/g)||[]).length||(text.match(/<Block\b/g)||[]).length;
  model.diag.xmlObjects=(text.match(/<(?:Block|Line|Annotation|State|Junction|Transition)\b/gi)||[]).length;
  const sys=elLocal(root)==="System"?root:(()=>{ const find=(el)=>{ for(const c of elChildren(el)){ if(elLocal(c)==="System"&&!elAttr(c,"Ref")) return c;
    const r=find(c); if(r) return r; } return null; }; return find(root)||root; })();
  parseSystemEl(sys,"<root>","<root>",model,ctx,sourceLabel||model.name,"");
  if(model.entities.size===0) return parseSlxFallback(text,model);
  return finalizeDiag(model);
}
function parseMdlText(text,model){
  model.diag.mode="mdl";
  const lines=text.split(/\r?\n/);
  const stack=[]; let current=null;
  const propRe=/^([A-Za-z_][\w.]*)\s+"([^"]*)"(?:\s+"([^"]*)")?$/;
  const numRe=/^([A-Za-z_][\w.]*)\s+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
  const pathOf=()=>{const names=stack.filter(f=>f.type==="system"&&f.props.Name).map(f=>f.props.Name);return names.length?"<root>/"+names.join("/"):"<root>";};
  for(const raw of lines){
    const l=raw.trim();
    if(/^(System|Block|Line|Annotation|ConfigurationParameters)\s*\{/.test(l)){
      const kind=l.split(/\s+/)[0];
      current={type:kind==="ConfigurationParameters"?"config":kind.toLowerCase(),props:{}};
      stack.push(current);continue;
    }
    if(l==="}"){
      const done=stack.pop();current=stack[stack.length-1]||null;
      if(!done)continue;
      if(done.type==="block"&&done.props.Name){
        const path=pathOf(),nm=done.props.Name,sid=done.props.SID||"";
        addEntity(model,{id:path+"/"+nm+"|"+sid,parent:path,path:path+"/"+nm,name:nm,type:done.props.BlockType||"Block",
          category:"block",props:done.props,sid,source:"mdl"});
      }else if(done.type==="line"){
        addEntity(model,{id:"<root>/Line|"+(done.props.SID||(done.props.Source||"")+"->"+(done.props.Destination||"")),parent:"<root>",
          path:"<root>/"+(done.props.Source||"?")+" → "+(done.props.Destination||"?"),name:(done.props.Source||"?")+" → "+(done.props.Destination||"?"),
          type:"Line",category:"line",props:done.props,source:"mdl"});
      }else if(done.type==="annotation"){
        addEntity(model,{id:"<root>/Annotation|"+(done.props.SID||done.props.Text||""),parent:"<root>",path:"<root>/Annotation",
          name:(done.props.Text||"(注释)").slice(0,60),type:"Annotation",category:"annotation",props:done.props,source:"mdl"});
      }else if(done.type==="config"){
        for(const [k,v] of Object.entries(done.props)) if(k!=="Name")
          addEntity(model,{id:"<config>/"+k,parent:"<config>",path:"<config>/"+k,name:k,type:"Parameter",category:"config",props:{Value:v},source:"mdl"});
      }
      continue;
    }
    if(!current)continue;
    const m=l.match(propRe);
    if(m){
      const k=m[1];
      if(current.type==="config"&&m[3]!==undefined)
        addEntity(model,{id:"<config>/"+m[2],parent:"<config>",path:"<config>/"+m[2],name:m[2],type:"Parameter",category:"config",props:{Value:m[3]},source:"mdl"});
      else current.props[k]=m[3]===undefined?m[2]:m[3];
    }else{
      const n=l.match(numRe);if(n)current.props[n[1]]=n[2];
    }
  }
  return finalizeDiag(model);
}

function parseModelBuffer(buf, name) {
  // .mdl 是纯文本模型，不能按 ZIP 解析；独立版同样优先按扩展名分流
  if (/\.mdl$/i.test(name)) { const m = makeModel(name); parseMdlText(buf.toString("utf8"), m); return m; }
  const files = readZip(buf);
  return parseModelPackage(files, name);
}
function computeDiff(base, cmp, opt) {
  const ids = new Set([...base.entities.keys(), ...cmp.entities.keys()]);
  const items = [], changedParents = new Set();
  const stats = { add: 0, del: 0, chg: 0, same: 0 };
  const warnings = [], renames = [];
  const rawAdd = [], rawDel = [];
  for (const id of ids) {
    const a = base.entities.get(id), b = cmp.entities.get(id);
    let status = "same", propDiffs = [];
    if (!a) status = "add";
    else if (!b) status = "del";
    else {
      const keys = new Set([...Object.keys(a.props || {}), ...Object.keys(b.props || {})]);
      for (const k of keys) {
        if (opt.ignoreLayout && LAYOUT_PROPS.has(k)) continue;
        const va = (a.props || {})[k] ?? "", vb = (b.props || {})[k] ?? "";
        if (propsChanged(va, vb)) propDiffs.push({ k, old: String(va), new: String(vb) });
      }
      status = propDiffs.length ? "chg" : "same";
    }
    const ref = a || b;
    const item = { id, status, parent: ref.parent, path: ref.path, name: ref.name, type: ref.type,
      category: ref.category, propDiffs, entityA: a, entityB: b, hasChildChange: false, renamed: false, moved: false, sid: ref.sid || "" };
    items.push(item); stats[status]++;
    if (status === "add") rawAdd.push(item);
    else if (status === "del") rawDel.push(item);
  }
  // SID 主键匹配：识别重命名 / 移动，消除「改名被误判为一删一增」
  const sidAdd = new Map(), sidDel = new Map();
  // 信号线 / Stateflow 转移的 SID 只是 XML 序号，重连线时会复用，不应用作重命名主键
  const sidMatchable = it => it.category !== "line" && !(it.category === "stateflow" && it.type === "Transition");
  for (const it of rawAdd) { if (!sidMatchable(it)) continue; const s = it.entityB && it.entityB.sid; if (s) { if (!sidAdd.has(s)) sidAdd.set(s, []); sidAdd.get(s).push(it); } }
  for (const it of rawDel) { if (!sidMatchable(it)) continue; const s = it.entityA && it.entityA.sid; if (s) { if (!sidDel.has(s)) sidDel.set(s, []); sidDel.get(s).push(it); } }
  const consumedAdd = new Set(), consumedDel = new Set();
  for (const [sid, dl] of sidDel) {
    const al = sidAdd.get(sid);
    if (!al) continue;
    if (al.length !== 1 || dl.length !== 1) { warnings.push("SID " + sid + " 在两侧出现重复对象，已跳过自动匹配"); continue; }
    const di = dl[0], ai = al[0], a = di.entityA, b = ai.entityB;
    if (a.category !== b.category || a.type !== b.type) {
      warnings.push("SID " + sid + " 类型不一致(" + a.type + " → " + b.type + ")，按删除+新增处理"); continue;
    }
    const pdiffs = [];
    const keys = new Set([...Object.keys(a.props || {}), ...Object.keys(b.props || {})]);
    for (const k of keys) {
      if (opt.ignoreLayout && LAYOUT_PROPS.has(k)) continue;
      const va = (a.props || {})[k] ?? "", vb = (b.props || {})[k] ?? "";
      if (propsChanged(va, vb)) pdiffs.push({ k, old: String(va), new: String(vb) });
    }
    const renamed = a.name !== b.name, moved = a.parent !== b.parent;
    if (renamed) pdiffs.unshift({ k: "Name", old: a.name, new: b.name });
    if (moved) pdiffs.unshift({ k: "(所在层级)", old: a.parent, new: b.parent });
    const merged = { id: ai.id, status: "chg", parent: b.parent, path: b.path, name: b.name, type: b.type,
      category: b.category, propDiffs: pdiffs, hasChildChange: false, renamed, moved, sid };
    di.mergedInto = merged.id; ai.mergedInto = merged.id;
    items.push(merged); stats.chg++; stats.add--; stats.del--;
    consumedAdd.add(ai.id); consumedDel.add(di.id);
    if (renames.length < 200) renames.push({ sid, from: a.name, to: b.name, path: b.path, fromId: di.id, toId: ai.id });
    if (renamed) warnings.push("重命名(SID " + sid + ")：" + a.name + " → " + b.name);
    if (moved) warnings.push("移动层级(SID " + sid + ")：" + a.parent + " → " + b.parent);
  }
  const remainAdd = new Map(), remainDel = new Map();
  for (const it of rawAdd) if (!consumedAdd.has(it.id)) remainAdd.set(it.parent + "/" + it.name, it);
  for (const it of rawDel) if (!consumedDel.has(it.id)) remainDel.set(it.parent + "/" + it.name, it);
  for (const k of remainAdd.keys()) if (remainDel.has(k)) warnings.push("同名但 SID 不同：" + k + "（可能为模块重建或 SID 重排）");
  const finalItems = items.filter(i => !i.mergedInto);
  for (const it of finalItems) {
    if (it.status === "same") continue;
    let p = it.parent;
    while (p && p !== "<root>" && p !== "<config>") {
      changedParents.add(p);
      const i = p.lastIndexOf("/"); p = i < 0 ? "<root>" : p.slice(0, i);
    }
  }
  for (const it of finalItems) if (it.status === "same" && changedParents.has(it.path)) it.hasChildChange = true;
  const rank = { chg: 0, add: 1, del: 2, same: 3 };
  finalItems.sort((x, y) => rank[x.status] !== rank[y.status] ? rank[x.status] - rank[y.status] : x.path.localeCompare(y.path));
  return { items: finalItems, byId: new Map(finalItems.map(i => [i.id, i])), changedParents, stats, warnings, renames };
}

/* ==================== 5. SVG 图形快照（与报告相同的 1:1 真实坐标） ==================== */
function parsePosition(s) {
  if (!s) return null;
  const m=String(s).match(/\[?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\]?/);
  if(!m) return null;
  const x1=+m[1],y1=+m[2],x2=+m[3],y2=+m[4];
  return {x:x1,y:y1,w:Math.abs(x2-x1),h:Math.abs(y2-y1),cx:(x1+x2)/2,cy:(y1+y2)/2};
}
function layoutNodes(model, diff, p) {
  const entries=[...(model.levels.get(p)||[])];
  const nodes=[],byName=new Map(),bySid=new Map(),PAD=48;
  const drawables=entries.filter(e=>e.category!=="line"&&!(e.category==="stateflow"&&e.type==="Transition"));
  const placed=[];let autoIdx=0;
  for(const e of drawables){
    const pos=parsePosition(e.props&&e.props.Position);
    const junc=e.category==="stateflow"&&e.type==="Junction";
    const defW=junc?18:(e.category==="annotation"?120:60),defH=junc?18:(e.category==="annotation"?30:24);
    if(pos&&pos.w>0&&pos.h>0)placed.push({e,x:pos.x,y:pos.y,w:pos.w,h:pos.h,real:true});
    else placed.push({e,w:defW,h:defH,real:false,autoIdx:autoIdx++});
  }
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
  for(const n of placed)if(n.real){minX=Math.min(minX,n.x);minY=Math.min(minY,n.y);maxX=Math.max(maxX,n.x+n.w);maxY=Math.max(maxY,n.y+n.h);}
  if(!isFinite(minX)){minX=0;minY=0;maxX=600;maxY=320;}
  const autoBaseY=maxY+70,ox=minX-PAD,oy=minY-PAD;
  for(const n of placed){
    let x=n.x,y=n.y;
    if(!n.real){const c=n.autoIdx%4,r=Math.floor(n.autoIdx/4);x=minX+c*150;y=autoBaseY+r*60;}
    const it=diff?diff.byId.get(n.e.id):null,st=it?it.status:"same";
    const node={id:n.e.id,e:n.e,status:st,hasChild:it?it.hasChildChange:false,x:x-ox,y:y-oy,w:n.w,h:n.h,cx:x-ox+n.w/2,cy:y-oy+n.h/2};
    nodes.push(node);byName.set(n.e.name,node);byName.set(n.e.path,node);
    if(n.e.sid)bySid.set(String(n.e.sid),node);
  }
  return{nodes,byName,bySid,ox,oy,lines:entries.filter(e=>e.category==="line"),transitions:entries.filter(e=>e.category==="stateflow"&&e.type==="Transition"),width:Math.max(620,maxX-ox+PAD),height:Math.max(360,Math.max(maxY,autoBaseY)-oy+PAD)};
}
let showUnchanged = true, optShowUnchanged = true;
const C = { add: "#16a34a", del: "#dc2626", chg: "#eab308", same: "#94a3b8" };
const colOf = (st, hc) => C[st === "same" && hc ? "chg" : st];
function renderSvg(model, diff, p, side) {
  const lay=layoutNodes(model,diff,p);
  let s=`<defs><marker id="ar_${side}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#64748b"/></marker></defs>`;
  const fillOf=st=>st==="add"?"#f0fdf4":st==="del"?"#fef2f2":st==="chg"?"#fefce8":"#ffffff";
  for(const e of lay.lines){
    const it=diff?diff.byId.get(e.id):null,st=it?it.status:"same",hc=it?it.hasChildChange:false,a=e.props||{};
    const src=lay.bySid.get(String(a.SID))||lay.byName.get(a.Source),dst=lay.byName.get(a.Destination);
    if(!src||!dst)continue;
    s+=`<path d="M${src.cx},${src.cy} L${dst.cx},${dst.cy}" fill="none" stroke="${colOf(st,hc)}" stroke-width="${st==="same"?1.2:2}"/>`;
  }
  const ordered=lay.nodes.filter(n=>n.status!=="del").concat(lay.nodes.filter(n=>n.status==="del"));
  for(const n of ordered){
    const col=colOf(n.status,n.hasChild),fill=fillOf(n.status),dash=n.status==="del"?' stroke-dasharray="5 3"':"";
    if(n.e.category==="stateflow"&&n.e.type==="Junction")s+=`<circle cx="${n.cx}" cy="${n.cy}" r="9" fill="${fill}" stroke="${col}" stroke-width="2"${dash}/>`;
    else{
      s+=`<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="4" fill="${fill}" stroke="${col}" stroke-width="${n.status==="same"?1.2:2.2}"${dash}/>`;
      const fs=Math.max(6,Math.min(11,n.h*.52));
      s+=`<text x="${n.cx}" y="${n.cy+fs*.35}" text-anchor="middle" font-size="${fs}" font-family="monospace" fill="#1e293b">${n.e.name}</text>`;
    }
  }
  return `<svg viewBox="0 0 ${lay.width} ${lay.height}" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%;display:block;background:#fff">${s}</svg>`;
}

/* ==================== 6. 报告输出 ==================== */
const ST_LABEL = { add: "新增", del: "删除", chg: "修改", same: "子层变更" };
// 与 modelDiff-standalone.html 同源的交互式报告运行时
const REPORT_RUNTIME = "function reportRuntime(){\n  const DATA=JSON.parse(document.getElementById(\"mddiff-data\").textContent);\n  const COL={add:\"#16a34a\",del:\"#dc2626\",chg:\"#eab308\",same:\"#94a3b8\"};\n  const FILL={add:\"#f0fdf4\",del:\"#fef2f2\",chg:\"#fefce8\",same:\"#ffffff\"};\n  const LBL={add:\"新增\",del:\"删除\",chg:\"修改\",same:\"子层变更\"};\n  const CATS={all:\"全部\",block:\"模块\",line:\"信号线\",annotation:\"注释\",stateflow:\"Stateflow\",config:\"配置\"};\n  const CONTAINER=new Set([\"SubSystem\",\"Chart\",\"ModelReference\",\"SFunction\",\"Stateflow\",\"SFun\",\"FunctionCall\",\"TriggeredSubSystem\",\"EnabledSubSystem\",\"MaskSubsys\"]);\n  const $=id=>document.getElementById(id);\n  function esc(s){return String(s==null?\"\":s).replace(/[&<>\"']/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",\"\\\"\":\"&quot;\",\"'\":\"&#39;\"}[c]));}\n  function parsePos(props){\n    const s=props&&props.Position; if(!s) return null;\n    const m=String(s).match(/\\[?\\s*(-?\\d+(?:\\.\\d+)?)\\s*[, ]\\s*(-?\\d+(?:\\.\\d+)?)\\s*[, ]\\s*(-?\\d+(?:\\.\\d+)?)\\s*[, ]\\s*(-?\\d+(?:\\.\\d+)?)\\s*\\]?/);\n    if(!m) return null;\n    const x1=+m[1],y1=+m[2],x2=+m[3],y2=+m[4];\n    return {x:x1,y:y1,w:Math.abs(x2-x1),h:Math.abs(y2-y1),cx:(x1+x2)/2,cy:(y1+y2)/2};\n  }\n  function parsePoints(props){\n    const raw=props&&(props.Points||props.points); if(!raw) return null;\n    const nums=String(raw).match(/-?\\d+(?:\\.\\d+)?/g);\n    if(!nums||nums.length<4) return null;\n    const pts=[]; for(let i=0;i+1<nums.length;i+=2) pts.push([+nums[i],+nums[i+1]]);\n    return pts.length>=2?pts:null;\n  }\n  function portNum(s){const m=String(s||\"\").match(/#(?:in|out):(\\d+)/);return m?+m[1]:1;}\n  function sidOf(s){const m=String(s||\"\").match(/^(\\d+)#/);return m?m[1]:null;}\n  function shortName(s){return String(s||\"\").split(\"→\")[0].trim();}\n  function lineEnds(p,lay){\n    const src=lay.bySid.get(sidOf(p.SrcPort)||String(p.SID||\"\"))||lay.byName.get(shortName(p.Source));\n    const dst=lay.bySid.get(sidOf(p.DstPort))||lay.byName.get(shortName(p.Destination));\n    return {src,dst};\n  }\n  function edgePoint(n,other,k,out){\n    const horiz=Math.abs(other.cx-n.cx)>=Math.abs(other.cy-n.cy);\n    const frac=k>1?0.2+0.6*((k-1)/Math.max(3,k)):0.5;\n    if(horiz){const right=other.cx>n.cx;return [n.x+(out?(right?n.w:0):(right?0:n.w)),n.y+n.h*frac];}\n    const down=other.cy>n.cy;\n    return [n.x+n.w*frac,n.y+(out?(down?n.h:0):(down?0:n.h))];\n  }\n  let secIdx=0, curPath=\"<root>\", zoom=1, panX=0, panY=0, selected=null, diffOnly=!!DATA.hideUnchanged, curCat=\"all\", filter=\"\", fitScale=1;\n  const sec=()=>DATA.sections[secIdx];\n  const mapOf=()=>{const m=new Map();for(const e of sec().entities) m.set(e.id,e);return m;};\n  const isContainer=e=>!!e&&(CONTAINER.has(e.type)||/Chart|SubSystem|Function|Mask/i.test(e.type));\n  const hasChildren=p=>sec().entities.some(e=>e.parent===p);\n  const colOf=e=>COL[e.status===\"same\"&&e.hasChildChange?\"chg\":e.status];\n  const statusOf=e=>e.status===\"same\"&&e.hasChildChange?\"chg\":e.status;\n  function childrenAt(path){\n    const list=sec().entities.filter(e=>e.parent===path);\n    return diffOnly?list.filter(e=>e.status!==\"same\"||e.hasChildChange):list;\n  }\n  function layout(entries){\n    // 1:1 忠实还原 .slx 的 Position 坐标与宽高，不做压缩与自动重排\n    const nodes=[],byName=new Map(),bySid=new Map(),PAD=48;\n    const drawables=entries.filter(e=>e.category!==\"line\"&&!(e.category===\"stateflow\"&&e.type===\"Transition\"));\n    const placed=[]; let autoIdx=0;\n    for(const e of drawables){\n      const pos=parsePos(e.props),sf=e.category===\"stateflow\",junc=sf&&e.type===\"Junction\";\n      const defW=junc?18:(e.category===\"annotation\"?120:(isContainer(e)?100:60));\n      const defH=junc?18:(e.category===\"annotation\"?30:24);\n      if(pos&&isFinite(pos.x)&&isFinite(pos.y)&&pos.w>0&&pos.h>0) placed.push({e,x:pos.x,y:pos.y,w:Math.max(6,pos.w),h:Math.max(6,pos.h),real:true});\n      else placed.push({e,w:defW,h:defH,real:false,autoIdx:autoIdx++});\n    }\n    // 删除态与新增态常占据同一位置（替换模块），仅对发生冲突的删除态做最小避让\n    const overlap=(a,b)=>Math.min(a.x+a.w,b.x+b.w)>Math.max(a.x,b.x)&&Math.min(a.y+a.h,b.y+b.h)>Math.max(a.y,b.y);\n    const others=placed.filter(p=>p.real&&p.e.status!==\"del\");\n    for(const p of placed){\n      if(p.e.status!==\"del\"||!p.real) continue;\n      if(!others.some(q=>overlap(p,q))) continue;\n      for(const [dx,dy] of [[0,56],[0,-56],[84,0],[-84,0],[0,96],[84,56],[-84,56]]){\n        const t={x:p.x+dx,y:p.y+dy,w:p.w,h:p.h};\n        if(!others.some(q=>overlap(t,q))){p.x=t.x;p.y=t.y;break;}\n      }\n    }\n    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;\n    for(const p of placed) if(p.real){\n      minX=Math.min(minX,p.x);minY=Math.min(minY,p.y);\n      maxX=Math.max(maxX,p.x+p.w);maxY=Math.max(maxY,p.y+p.h);\n    }\n    if(!isFinite(minX)){minX=0;minY=0;maxX=600;maxY=320;}\n    const autoBaseY=maxY+70, ox=minX-PAD, oy=minY-PAD;\n    for(const p of placed){\n      let x=p.x,y=p.y;\n      if(!p.real){const c=p.autoIdx%4,r=Math.floor(p.autoIdx/4);x=minX+c*150;y=autoBaseY+r*60;}\n      const n={id:p.e.id,e:p.e,x:x-ox,y:y-oy,w:p.w,h:p.h,cx:x-ox+p.w/2,cy:y-oy+p.h/2};\n      nodes.push(n);byName.set(p.e.name,n);byName.set(p.e.path,n);\n      if(p.e.sid)bySid.set(String(p.e.sid),n);\n    }\n    return{nodes,byName,bySid,ox,oy,lines:entries.filter(e=>e.category===\"line\"),transitions:entries.filter(e=>e.category===\"stateflow\"&&e.type===\"Transition\"),width:Math.max(620,maxX-ox+PAD),height:Math.max(360,Math.max(maxY,autoBaseY)-oy+PAD)};\n  }\n  function fitView(){\n    const lay=layout(childrenAt(curPath));\n    const box=$(\"svgWrap\"),w=box.clientWidth||900,h=box.clientHeight||520;\n    fitScale=Math.max(.08,Math.min(2,Math.min(w/lay.width,h/lay.height)*.96));\n    zoom=fitScale;panX=(w-lay.width*zoom)/2;panY=(h-lay.height*zoom)/2;\n  }\n  function fit100(){\n    const lay=layout(childrenAt(curPath));\n    const box=$(\"svgWrap\"),w=box.clientWidth||900,h=box.clientHeight||520;\n    zoom=1;panX=Math.max(20,(w-lay.width)/2);panY=Math.max(20,(h-lay.height)/2);renderSvg();\n  }\n  function renderSvg(){\n    const svg=$(\"svgCanvas\"),entries=childrenAt(curPath),lay=layout(entries),ox=lay.ox,oy=lay.oy;\n    let s=`<defs><marker id=\"arMd\" markerWidth=\"8\" markerHeight=\"8\" refX=\"7\" refY=\"4\" orient=\"auto\"><path d=\"M0,0 L8,4 L0,8 z\" fill=\"#94a3b8\"/></marker></defs>`;\n    s+=`<g class=\"viewport\" transform=\"translate(${panX},${panY}) scale(${zoom})\">`;\n    for(const e of lay.lines){\n      const p=e.props||{},col=colOf(e);\n      const dash=e.status===\"del\"?'stroke-dasharray=\"5 4\"':\"\";\n      const pts=parsePoints(p);\n      let d=null;\n      if(pts) d=\"M\"+(pts[0][0]-ox)+\",\"+(pts[0][1]-oy)+pts.slice(1).map(q=>\" L\"+(q[0]-ox)+\",\"+(q[1]-oy)).join(\"\");\n      else{\n        const {src,dst:dstN}=lineEnds(p,lay);\n        if(src&&dstN){\n          const a=edgePoint(src,dstN,portNum(p.SrcPort),true);\n          const b=edgePoint(dstN,src,portNum(p.DstPort),false);\n          const mx=(a[0]+b[0])/2;\n          d=`M${a[0]},${a[1]} L${mx},${a[1]} L${mx},${b[1]} L${b[0]},${b[1]}`;\n        }\n      }\n      if(d)s+=`<path d=\"${d}\" fill=\"none\" stroke=\"${col}\" stroke-width=\"${e.status===\"same\"?1.2:2}\" ${dash} marker-end=\"url(#arMd)\"/>`;\n    }\n    let ti=0;\n    for(const n of lay.transitions){\n      const p=n.e.props||{},src=lay.byName.get(p.Source),dst=lay.byName.get(p.Destination);\n      if(!src||!dst)continue;\n      const off=(ti%3)*20;ti++;\n      const mx=(src.cx+dst.cx)/2,my=(src.cy+dst.cy)/2-18-off,col=colOf(n.e);\n      s+=`<path d=\"M${src.cx},${src.cy} Q${mx},${my} ${dst.cx},${dst.cy}\" fill=\"none\" stroke=\"${col}\" stroke-width=\"${n.e.status===\"same\"?1.2:2}\" marker-end=\"url(#arMd)\"/>`;\n      if(p.Label||p.Text)s+=`<text x=\"${mx}\" y=\"${my-4}\" text-anchor=\"middle\" font-size=\"10\" font-family=\"monospace\" fill=\"#334155\">${esc(String(p.Label||p.Text).slice(0,48))}</text>`;\n    }\n    const ordered=lay.nodes.filter(n=>n.e.status!==\"del\").concat(lay.nodes.filter(n=>n.e.status===\"del\"));\n    for(const n of ordered){\n      const e=n.e;\n      if(e.category===\"line\"||(e.category===\"stateflow\"&&e.type===\"Transition\"))continue;\n      const col=colOf(e),st=statusOf(e),fill=e.status===\"del\"?\"#fef2f2\":FILL[st];\n      const strokeW=st===\"same\"?1.1:2.1,dash=e.status===\"del\"?'stroke-dasharray=\"5 4\"':\"\";\n      const drillable=isContainer(e)||hasChildren(e.path);\n      const cls=\"mdnode\"+(drillable?\" drill\":\"\")+(selected===e.id?\" selected\":\"\");\n      const attrs=`data-id=\"${esc(e.id)}\" data-path=\"${esc(e.path)}\" data-name=\"${esc(e.name)}\" data-status=\"${st}\"${e.status===\"del\"?' opacity=\".78\"':\"\"}`;\n      const x=n.x,y=n.y,w=n.w,h=n.h;\n      if(e.category===\"stateflow\"&&e.type===\"Junction\"){\n        s+=`<circle class=\"${cls}\" ${attrs} cx=\"${n.cx}\" cy=\"${n.cy}\" r=\"${Math.max(4,Math.min(9,w/2))}\" fill=\"${fill}\" stroke=\"${col}\" stroke-width=\"${strokeW}\" ${dash}/>`;\n      }else if(e.category===\"annotation\"){\n        s+=`<g class=\"${cls}\" ${attrs}><rect x=\"${x}\" y=\"${y}\" width=\"${w}\" height=\"${h}\" rx=\"3\" fill=\"${fill}\" stroke=\"${col}\" stroke-width=\"${strokeW}\" stroke-dasharray=\"3 3\"/><text x=\"${x+5}\" y=\"${y+13}\" font-size=\"10\" font-family=\"monospace\" fill=\"#475569\">${esc(String(e.props.Text||\"\").slice(0,Math.max(6,Math.floor(w/7))))}</text></g>`;\n      }else{\n        const sf=e.category===\"stateflow\",compact=h<26||w<50;\n        const fs=Math.max(6,Math.min(11,h*0.52));\n        const maxChars=Math.max(3,Math.floor((w-6)/(fs*0.62)));\n        s+=`<g class=\"${cls}\" ${attrs}>`;\n        s+=`<rect x=\"${x}\" y=\"${y}\" width=\"${w}\" height=\"${h}\" rx=\"${sf?8:3}\" fill=\"${fill}\" stroke=\"${col}\" stroke-width=\"${strokeW}\" ${dash}/>`;\n        if(!compact){\n          const bh=Math.min(15,h*0.34);\n          s+=`<rect x=\"${x}\" y=\"${y}\" width=\"${w}\" height=\"${bh}\" rx=\"2\" fill=\"${col}\" opacity=\".14\"/>`;\n          s+=`<text x=\"${x+5}\" y=\"${y+bh-3}\" font-size=\"${Math.min(9,bh*.8)}\" font-family=\"monospace\" fill=\"${col}\" font-weight=\"700\">${esc(String(e.type||\"\").slice(0,Math.max(4,Math.floor(w/6))))}</text>`;\n          s+=`<text x=\"${x+5}\" y=\"${y+bh+(h-bh)/2+3}\" font-size=\"${fs}\" font-family=\"monospace\" fill=\"#1e293b\" font-weight=\"600\">${esc(String(e.name||\"\").slice(0,maxChars))}</text>`;\n          if(drillable&&h>52)s+=`<text x=\"${x+5}\" y=\"${y+h-5}\" font-size=\"8\" font-family=\"monospace\" fill=\"${col}\">双击进入 ↗</text>`;\n          if(e.propDiffs&&e.propDiffs.length&&w>90)s+=`<text x=\"${x+w-5}\" y=\"${y+h-5}\" text-anchor=\"end\" font-size=\"8\" font-family=\"monospace\" fill=\"#a16207\">${e.propDiffs.length} 项参数</text>`;\n        }else{\n          const lx=n.cx,ly=n.cy+fs*.35;\n          const txt=esc(String(e.name||\"\"));\n          if(compact)s+=`<text x=\"${n.cx}\" y=\"${y+h+11}\" text-anchor=\"middle\" font-size=\"10\" font-family=\"monospace\" fill=\"${st===\"same\"?\"#475569\":col}\" stroke=\"#ffffff\" stroke-width=\"2.5\" paint-order=\"stroke\" font-weight=\"${st===\"same\"?\"500\":\"700\"}\">${txt}</text>`;\n          else s+=`<text x=\"${lx}\" y=\"${ly}\" text-anchor=\"middle\" font-size=\"${fs}\" font-family=\"monospace\" fill=\"#1e293b\" font-weight=\"${st===\"same\"?\"500\":\"700\"}\">${txt}</text>`;\n        }\n        s+=`</g>`;\n      }\n    }\n    s+=`</g>`;\n    if(!entries.length)s+=`<text x=\"40\" y=\"42\" font-size=\"13\" font-family=\"monospace\" fill=\"#94a3b8\">该层级无对象（空子系统），点击「↑ 上层」返回</text>`;\n    svg.innerHTML=s;\n  }\n  function propsHtml(e){\n    if(!e.propDiffs||!e.propDiffs.length)return\"\";\n    return e.propDiffs.map(p=>`<div class=\"kv\"><span class=\"k\">${esc(p.k)}</span><span class=\"old\">${esc(p.old.slice(0,120))}</span><span class=\"arr\">→</span><span class=\"new\">${esc(p.new.slice(0,120))}</span></div>`).join(\"\");\n  }\n  function tooltipHtml(e){\n    const st=statusOf(e);\n    let h=`<div class=\"tt-head\"><span class=\"badge ${st}\">${LBL[st]}</span><b>${esc(e.name)}</b></div><div class=\"tt-path\">${esc(e.path)}</div>`;\n    if(e.propDiffs&&e.propDiffs.length){\n      h+=`<div class=\"tt-title\">标定量 / 参数变更（Base → Compare）</div>${propsHtml(e)}`;\n    }else if(e.status===\"same\"&&e.hasChildChange){\n      h+=`<div class=\"tt-title\">子层存在变更，双击进入查看</div>`;\n    }else if(e.status===\"add\"||e.status===\"del\"){\n      const drillable=isContainer(e)||hasChildren(e.path);\n      h+=`<div class=\"tt-title\">${e.status===\"add\"?\"该模块为新增\":\"该模块已删除\"}${drillable?\" · 双击进入查看内部变更\":\"\"}</div>`;\n    }\n    return h;\n  }\n  function renderDetail(){\n    const box=$(\"detailBox\"),e=selected?mapOf().get(selected):null;\n    if(!e){box.innerHTML='<div class=\"empty\">单击模块查看详情；悬停黄色模块可直接看到标定量改动值；双击可下钻子层</div>';return;}\n    const st=statusOf(e),drillable=isContainer(e)||hasChildren(e.path);\n    box.innerHTML=`<div class=\"det-head\"><span class=\"badge ${st}\">${LBL[st]}</span><b>${esc(e.name)}</b></div>\n      <div class=\"det-path\">${esc(e.path)}</div><div class=\"det-type\">类型：${esc(e.type)} ｜ 分类：${esc(CATS[e.category]||e.category)}</div>\n      ${(e.propDiffs&&e.propDiffs.length)?`<div class=\"tt-title\">标定量 / 参数变更</div>${propsHtml(e)}`:\"\"}\n      ${drillable?`<button class=\"btn small\" id=\"btnDrillSel\" style=\"margin-top:10px\">进入该层 ↗</button>`:\"\"}`;\n    const b=$(\"btnDrillSel\");if(b)b.onclick=()=>drill(e.path);\n  }\n  function renderList(){\n    const holder=$(\"diffList\"),q=filter.trim().toLowerCase();\n    let items=sec().items.filter(i=>i.status!==\"same\"||i.hasChildChange);\n    if(curCat!==\"all\")items=items.filter(i=>i.category===curCat);\n    if(q)items=items.filter(i=>(i.path+\" \"+i.name+\" \"+JSON.stringify(i.propDiffs||[])).toLowerCase().includes(q));\n    $(\"listCount\").textContent=items.length+\" 项\";\n    if(!items.length){holder.innerHTML='<div class=\"empty\">该分类下没有差异</div>';return;}\n    holder.innerHTML=items.map(i=>{\n      const st=statusOf(i),p=i.propDiffs&&i.propDiffs.length?propsHtml(i):\"\";\n      return `<div class=\"ditem ${st} ${selected===i.id?\" sel\":\"\"}\" data-id=\"${esc(i.id)}\" data-parent=\"${esc(i.parent)}\">\n        <div class=\"row1\"><span class=\"badge ${st}\">${LBL[st]}</span><b>${esc(i.name)}</b><span style=\"margin-left:auto;color:#64748b;font-size:10px\">${esc(i.type)}</span></div>\n        <div class=\"path\">${esc(i.path)}</div>${p?`<div class=\"props\">${p}</div>`:\"\"}</div>`;\n    }).join(\"\");\n  }\n  function renderCrumb(){\n    const parts=curPath===\"<root>\"?[\"<root>\"]:curPath.split(\"/\");\n    let acc=\"\";\n    $(\"crumb\").innerHTML=parts.map((p,i)=>{\n      acc=i===0?\"<root>\":acc+\"/\"+p;\n      const target=acc;\n      return `<button class=\"crumbBtn\" data-path=\"${esc(target)}\" ${i===parts.length-1?'style=\"font-weight:700;color:#1d4ed8\"':\"\"}>${esc(p)}</button>`;\n    }).join('<span class=\"sep\">/</span>');\n    $(\"crumb\").querySelectorAll(\".crumbBtn\").forEach(b=>b.onclick=()=>{curPath=b.dataset.path;fitView();renderAll();});\n    $(\"btnUp\").disabled=curPath===\"<root>\";\n  }\n  function renderTables(){\n    const holder=$(\"tables\");\n    let html=\"\";\n    for(const k in CATS){\n      const rows=sec().items.filter(i=>i.status!==\"same\"&&(k===\"all\"||i.category===k));\n      if(!rows.length)continue;\n      html+=`<h2>${CATS[k]} <small>(${rows.length})</small></h2><table><thead><tr><th>状态</th><th>对象 / 路径</th><th>类型</th><th>属性变更（Base → Compare）</th></tr></thead><tbody>`;\n      for(const it of rows){\n        const st=statusOf(it),p=it.propDiffs&&it.propDiffs.length?propsHtml(it):\"—\";\n        html+=`<tr class=\"trow\" data-id=\"${esc(it.id)}\" data-parent=\"${esc(it.parent)}\"><td class=\"${st}\">${LBL[st]}</td><td><b>${esc(it.name)}</b><div class=\"p\">${esc(it.path)}</div></td><td>${esc(it.type)}</td><td class=\"mono\">${p}</td></tr>`;\n      }\n      html+=\"</tbody></table>\";\n    }\n    holder.innerHTML=html;\n    holder.querySelectorAll(\".trow\").forEach(tr=>tr.onclick=()=>navigate(tr.dataset.parent,tr.dataset.id));\n  }\n  function renderAll(){renderCrumb();renderSvg();renderList();renderDetail();renderTables();}\n  function drill(path){\n    if(!path||path===\"<root>\"||path===\"<config>\")return;\n    // 新增/删除的容器即使内部为空也允许进入，由空层提示引导返回\n    const ent=sec().entities.find(e=>e.path===path);\n    if(!hasChildren(path)&&!isContainer(ent))return;\n    curPath=path;selected=null;fitView();renderAll();\n  }\n  function navigate(parent,id){\n    if(parent&&parent!==\"<config>\"&&hasChildren(parent))curPath=parent;\n    selected=id;fitView();renderAll();\n    const el=$(\"diffList\").querySelector('.ditem[data-id=\"'+CSS.escape(id)+'\"]');\n    if(el)el.scrollIntoView({block:\"nearest\"});\n  }\n  function bind(){\n    $(\"btnUp\").onclick=()=>{if(curPath===\"<root>\")return;const i=curPath.lastIndexOf(\"/\");curPath=i<0?\"<root>\":curPath.slice(0,i);fitView();renderAll();};\n    $(\"btnRoot\").onclick=()=>{curPath=\"<root>\";selected=null;fitView();renderAll();};\n    $(\"btnFit\").onclick=()=>{fitView();renderSvg();};\n    $(\"btn100\").onclick=()=>fit100();\n    $(\"btnZoomIn\").onclick=()=>{zoom*=1.2;renderSvg();};\n    $(\"btnZoomOut\").onclick=()=>{zoom/=1.2;renderSvg();};\n    $(\"chkDiffOnly\").onchange=e=>{diffOnly=e.target.checked;fitView();renderAll();};\n    $(\"selModel\").onchange=e=>{secIdx=+e.target.value;curPath=\"<root>\";selected=null;fitView();renderAll();};\n    $(\"catTabs\").onclick=e=>{const b=e.target.closest(\"button[data-cat]\");if(!b)return;curCat=b.dataset.cat;$(\"catTabs\").querySelectorAll(\"button\").forEach(x=>x.classList.toggle(\"active\",x===b));renderList();};\n    $(\"filterText\").oninput=e=>{filter=e.target.value;renderList();};\n    $(\"diffList\").onclick=e=>{const it=e.target.closest(\".ditem\");if(it)navigate(it.dataset.parent,it.dataset.id);};\n    const svg=$(\"svgCanvas\"),tip=$(\"tip\");\n    svg.addEventListener(\"mousemove\",e=>{\n      const n=e.target.closest(\"[data-id]\");\n      if(!n){tip.style.display=\"none\";return;}\n      const e0=mapOf().get(n.dataset.id);\n      if(!e0){tip.style.display=\"none\";return;}\n      tip.innerHTML=tooltipHtml(e0);tip.style.display=\"block\";\n      const x=Math.min(e.clientX+14,window.innerWidth-360),y=Math.min(e.clientY+14,window.innerHeight-210);\n      tip.style.left=Math.max(8,x)+\"px\";tip.style.top=Math.max(8,y)+\"px\";\n    });\n    svg.addEventListener(\"mouseleave\",()=>{tip.style.display=\"none\";});\n    svg.addEventListener(\"click\",e=>{\n      const n=e.target.closest(\"[data-id]\");if(!n)return;\n      selected=n.dataset.id;\n      svg.querySelectorAll(\"[data-id]\").forEach(x=>x.classList.toggle(\"selected\",x.dataset.id===selected));\n      renderDetail();renderList();\n    });\n    svg.addEventListener(\"dblclick\",e=>{\n      const n=e.target.closest(\"[data-path]\");if(n)drill(n.dataset.path);\n    });\n    let drag=null;\n    svg.addEventListener(\"mousedown\",e=>{if(e.button===0)drag={x:e.clientX,y:e.clientY,px:panX,py:panY};});\n    window.addEventListener(\"mousemove\",e=>{if(!drag)return;panX=drag.px+e.clientX-drag.x;panY=drag.py+e.clientY-drag.y;svg.querySelector(\".viewport\").setAttribute(\"transform\",\"translate(\"+panX+\",\"+panY+\") scale(\"+zoom+\")\");});\n    window.addEventListener(\"mouseup\",()=>{drag=null;});\n    window.addEventListener(\"keydown\",e=>{if(e.key===\"Escape\"&&curPath!==\"<root>\"){$(\"btnUp\").click();}});\n    window.addEventListener(\"resize\",()=>{fitView();renderSvg();});\n  }\n  if(DATA.sections.length>1){\n    $(\"modelSelect\").style.display=\"inline-block\";\n    $(\"selModel\").innerHTML=DATA.sections.map((s,i)=>`<option value=\"${i}\">${esc(s.name)}</option>`).join(\"\");\n  }\n  $(\"meta\").textContent=DATA.meta;\n  $(\"chkDiffOnly\").checked=diffOnly;\n  $(\"stAdd\").textContent=DATA.stats.add;$(\"stDel\").textContent=DATA.stats.del;\n  $(\"stChg\").textContent=DATA.stats.chg;$(\"stSame\").textContent=DATA.stats.same;\n  fitView();bind();renderAll();\n}";

function buildHtmlReport(results, meta) {
  const total = results.reduce((a, r) => { for (const k of ["add","del","chg","same"]) a[k] += r.diff.stats[k]; return a; }, {add:0,del:0,chg:0,same:0});
  const sections = results.map(r => {
    const entityMap = new Map();
    for (const m of [r.base, r.cmp]) {
      for (const [id, e] of m.entities) {
        const cur = entityMap.get(id);
        if (!cur) entityMap.set(id, Object.assign({}, e, {propDiffs:[], status:"same", hasChildChange:false}));
        else if (m === r.cmp) { cur.props = Object.assign({}, cur.props, e.props); cur.name = e.name; }
      }
    }
    for (const rn of (r.diff.renames || [])) entityMap.delete(rn.fromId);
    for (const it of r.diff.items) {
      const e = entityMap.get(it.id);
      if (e) { e.status = it.status; e.propDiffs = it.propDiffs || []; e.hasChildChange = !!it.hasChildChange; }
    }
    return {
      name: r.file, baseName: r.base.name, cmpName: r.cmp.name, diagNote: r.diagNote || "",
      entities: [...entityMap.values()],
      items: r.diff.items.map(i => ({id:i.id, status:i.status, parent:i.parent, path:i.path, name:i.name,
        type:i.type, category:i.category, propDiffs:i.propDiffs, hasChildChange:!!i.hasChildChange}))
    };
  });
  const payload = { meta: meta + "\n生成时间：" + new Date().toLocaleString("zh-CN"), stats: total, hideUnchanged: !showUnchanged, sections };
  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  const cats = {all:"全部", block:"模块", line:"信号线", annotation:"注释", stateflow:"Stateflow", config:"配置"};
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>modelDiff 交互式分层变更报告</title>
<style>
*{box-sizing:border-box}body{font:13px/1.55 -apple-system,"Microsoft YaHei",sans-serif;color:#1e293b;margin:0;background:#f8fafc}
.wrap{max-width:1500px;margin:0 auto;padding:18px}h1{font-size:20px;margin:0 0 6px;border-bottom:3px solid #2563eb;padding-bottom:8px}
.meta{color:#64748b;font-size:12px;white-space:pre-line}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:12px 0}
.card{border:1px solid #d7dee8;border-radius:6px;padding:8px;text-align:center;background:#fff}.card b{font-size:22px;display:block}
.a,.add{color:#16a34a}.d,.del{color:#dc2626}.c,.chg{color:#a16207}.same{color:#64748b}
.legend{font-size:12px;color:#64748b;margin-bottom:10px}
.bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;background:#fff;border:1px solid #d7dee8;border-radius:6px;padding:8px 10px;margin-bottom:8px}
.btn{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:4px;padding:4px 9px;cursor:pointer;font-size:12px}.btn:hover{border-color:#2563eb;color:#2563eb}.btn:disabled{opacity:.4;cursor:default}
.btn.small{padding:3px 8px;font-size:11px}.crumbBtn{border:none;background:none;color:#334155;cursor:pointer;font:inherit;padding:0 2px}.crumbBtn:hover{text-decoration:underline}
.sep{color:#94a3b8}.bar label{font-size:12px;color:#475569;display:inline-flex;align-items:center;gap:4px;margin-left:6px}
.work{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:10px;align-items:start}
.panel{background:#fff;border:1px solid #d7dee8;border-radius:6px;overflow:hidden}
.panel h2{font-size:13px;margin:0;padding:8px 10px;border-bottom:1px solid #e2e8f0;background:#f8fafc;display:flex;align-items:center;gap:8px}
#svgWrap{height:540px;position:relative;background:#fff}
#svgCanvas{width:100%;height:100%;display:block;cursor:grab;user-select:none}
.mdnode{cursor:pointer}.mdnode.drill{cursor:zoom-in}.mdnode.selected rect,.mdnode.selected circle{filter:drop-shadow(0 0 4px rgba(37,99,235,.65));stroke-width:3.2!important}
.badge{display:inline-block;font-size:10px;padding:1px 6px;border-radius:3px;font-weight:700;white-space:nowrap}
.badge.add{background:#dcfce7;color:#15803d}.badge.del{background:#fee2e2;color:#b91c1c}.badge.chg{background:#fef9c3;color:#a16207}.badge.same{background:#e2e8f0;color:#475569}
#detailBox{padding:10px;border-bottom:1px solid #e2e8f0;max-height:220px;overflow:auto}
.det-head{display:flex;align-items:center;gap:6px}.det-path,.tt-path,.p{font:11px monospace;color:#64748b;word-break:break-all}
.det-type{font-size:11px;color:#64748b;margin-top:2px}.tt-title{font-size:11px;font-weight:700;color:#475569;margin:7px 0 4px;border-top:1px dashed #e2e8f0;padding-top:6px}
.kv{display:flex;gap:6px;align-items:baseline;font:11px monospace;padding:2px 0;border-bottom:1px dotted #e2e8f0;flex-wrap:wrap}
.kv .k{color:#334155;font-weight:700;min-width:58px}.kv .old{color:#dc2626;background:#fef2f2;padding:0 3px;border-radius:2px}
.kv .new{color:#16a34a;background:#f0fdf4;padding:0 3px;border-radius:2px}.kv .arr{color:#94a3b8}
#catTabs{display:flex;gap:4px;flex-wrap:wrap;padding:6px 8px;border-bottom:1px solid #e2e8f0}
#catTabs button{border:1px solid #e2e8f0;background:#fff;border-radius:4px;padding:2px 7px;font-size:11px;cursor:pointer;color:#475569}
#catTabs button.active{background:#2563eb;color:#fff;border-color:#2563eb}
#filterText{border:1px solid #e2e8f0;border-radius:4px;padding:5px 8px;font-size:12px;margin:6px 8px 0;width:calc(100% - 16px)}
#diffList{max-height:300px;overflow:auto;padding:6px 8px}
.ditem{border:1px solid #e2e8f0;border-left:3px solid #94a3b8;border-radius:4px;padding:6px 8px;margin:6px 0;cursor:pointer;background:#fff}
.ditem.add{border-left-color:#16a34a}.ditem.del{border-left-color:#dc2626}.ditem.chg{border-left-color:#eab308}
.ditem.sel{background:#eff6ff;border-color:#93c5fd}.row1{display:flex;align-items:center;gap:6px}.props{margin-top:4px}
.empty{color:#94a3b8;font-size:12px;padding:14px 8px;text-align:center}
#tip{position:fixed;display:none;z-index:99;pointer-events:none;max-width:340px;background:#fff;border:1px solid #cbd5e1;border-left:4px solid #eab308;border-radius:6px;box-shadow:0 8px 24px rgba(15,23,42,.16);padding:9px 11px;font-size:12px}
.tt-head{display:flex;align-items:center;gap:6px}
.tables{margin-top:22px}h2{margin-top:22px;border-left:4px solid #2563eb;padding-left:10px;font-size:15px}
table{width:100%;border-collapse:collapse;margin:8px 0;background:#fff}th,td{border:1px solid #d7dee8;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f1f5f9}tr.trow{cursor:pointer}tr.trow:hover{background:#f1f5f9}
code{background:#f1f5f9;padding:1px 4px;border-radius:3px}.mono{font:11px monospace}
.warn{background:#fef9c3;border:1px solid #eab308;padding:6px 10px;border-radius:4px;color:#854d0e;font-size:12px;margin:8px 0}
@media(max-width:1000px){.work{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<h1>modelDiff 交互式分层变更报告</h1>
<div class="meta" id="meta"></div>
<div class="cards"><div class="card"><b class="a" id="stAdd">0</b>新增</div><div class="card"><b class="d" id="stDel">0</b>删除</div><div class="card"><b class="c" id="stChg">0</b>修改</div><div class="card"><b id="stSame">0</b>未变对象</div></div>
<div class="legend">图例：<span class="a">■ 新增</span> <span class="d">■ 删除</span> <span class="c">■ 修改（含父层黄标）</span> <span style="color:#94a3b8">■ 旧模型上下文</span> ｜ 双击模块进入下一层级，悬停黄色模块查看标定量改动值，单击固定查看详情</div>
<div class="bar">
  <button class="btn" id="btnUp">↑ 上层</button><button class="btn" id="btnRoot">根层</button>
  <button class="btn" id="btnFit">适应窗口</button><button class="btn" id="btn100">1:1 原始坐标</button><button class="btn" id="btnZoomIn">＋</button><button class="btn" id="btnZoomOut">－</button>
  <span id="crumb" style="margin-left:6px"></span>
  <span id="modelSelect" style="display:none"><select id="selModel" class="btn"></select></span>
  <label><input type="checkbox" id="chkDiffOnly"> 仅显示变更</label>
</div>
<div class="work">
  <div class="panel"><h2>模型层级视图（1:1 还原 .slx 原始 Position 坐标与尺寸）</h2><div id="svgWrap"><svg id="svgCanvas" xmlns="http://www.w3.org/2000/svg"></svg></div></div>
  <div class="panel"><h2>对象详情与变更列表 <span id="listCount" style="margin-left:auto;color:#64748b;font-weight:400"></span></h2>
    <div id="detailBox"></div><div id="catTabs">${Object.entries(cats).map(([k,v])=>`<button data-cat="${k}" class="${k==="all"?"active":""}">${v}</button>`).join("")}</div>
    <input id="filterText" placeholder="搜索模块名 / 标定量 / 属性值…"><div id="diffList"></div>
  </div>
</div>
<div class="tables" id="tables"></div>
</div><div id="tip"></div>
<script type="application/json" id="mddiff-data">${json}</script>
<script>(${REPORT_RUNTIME})();</script>
</body></html>`;
}

// 门禁判定集中在一处，CLI 退出码与 JUnit 通过/失败保持一致
function evaluateGate(a, results) {
  const total = results.reduce((acc, r) => {
    for (const k of ["add", "del", "chg", "same"]) acc[k] += r.diff.stats[k];
    return acc;
  }, { add: 0, del: 0, chg: 0, same: 0 });
  const minConf = Number(a["min-confidence"]);
  const lowConf = !Number.isNaN(minConf) && results.some(r => r.base.diag.confidence < minConf || r.cmp.diag.confidence < minConf);
  const maxAdd = Number(a["max-add"]), maxDel = Number(a["max-del"]), maxChg = Number(a["max-chg"]);
  const over = (!Number.isNaN(maxAdd) && total.add > maxAdd) || (!Number.isNaN(maxDel) && total.del > maxDel) || (!Number.isNaN(maxChg) && total.chg > maxChg);
  const failOnChange = !!a["fail-on-change"] && (total.add + total.del + total.chg > 0);
  return { total, minConf, lowConf, over, failOnChange, failed: lowConf || over || failOnChange };
}
function buildJUnit(results, gate) {
  const gateFailed = !!(gate && gate.failed);
  let cases = "", failures = 0;
  for (const r of results) {
    const s = r.diff.stats, n = s.add + s.del + s.chg;
    const name = esc(r.file);
    const msg = `新增 ${s.add} / 删除 ${s.del} / 修改 ${s.chg}`;
    if (!gateFailed || n === 0) {
      cases += `<testcase classname="modelDiff" name="${name}">${n ? `<system-out>${esc(msg)}</system-out>` : ""}</testcase>`;
    } else {
      failures++;
      const body = r.diff.items.filter(i => i.status !== "same").map(i => `${ST_LABEL[i.status]} ${i.path} ${i.propDiffs.map(p => p.k + ":" + p.old + "->" + p.new).join(", ")}`).join("\n");
      cases += `<testcase classname="modelDiff" name="${name}"><failure message="${esc(msg + "（超出门禁阈值）")}">${esc(body)}</failure></testcase>`;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="modelDiff" tests="${results.length}" failures="${failures}">${cases}</testsuite></testsuites>`;
}
// 生成供 GitLab MR 评论直接使用的 Markdown 摘要
function buildMarkdownSummary(results, meta, gate) {
  const L = ["## modelDiff 模型变更摘要", "", meta, "",
    `- 新增 ${gate.total.add} / 删除 ${gate.total.del} / 修改 ${gate.total.chg} / 未变 ${gate.total.same}`,
    `- 门禁：${gate.failed ? "未通过" : "通过"}`];
  for (const r of results) {
    L.push("", `### ${r.file}`, `- ${diagSummary(r.base)} → ${diagSummary(r.cmp)}`);
    const items = r.diff.items.filter(i => i.status !== "same");
    if (!items.length) { L.push("- 无变更"); continue; }
    L.push("", "| 状态 | 对象 | 属性变更 |", "| --- | --- | --- |");
    for (const it of items) {
      const props = it.propDiffs.map(p => `${p.k}: ${p.old} → ${p.new}`).join("; ").replace(/\|/g, "\\|").replace(/\r?\n/g, " ") || "—";
      const label = it.category === "annotation" && it.name && it.name !== "(注释)" ? `${it.path}（${it.name}）` : it.path;
      L.push(`| ${it.renamed ? "重命名" : ST_LABEL[it.status]} | \`${label}\` | ${props} |`);
    }
    if (r.diff.warnings.length) L.push("", "> 诊断提示：" + r.diff.warnings.slice(0, 8).join("；"));
  }
  return L.join("\n") + "\n";
}

/* ==================== 7. CLI 主流程 ==================== */
function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith("--")) a[k.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return a;
}
function git(args, cwd) { return execFileSync("git", args, { cwd, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
function main() {
  const a = parseArgs(process.argv.slice(2));
  const cwd = a.cwd ? path.resolve(a.cwd) : undefined;
  if (a.version) { console.log("modelDiff CLI v" + VERSION); return 0; }
  if (a.help || a.h) {
    console.log(`modelDiff CLI — Simulink 模型差分（GitLab CI 可用，零依赖）
  --base <file>          基线 .slx / .mdl
  --compare <file>       新版 .slx / .mdl
  --git                  Git 模式：自动找出两 ref 间变更的模型文件并逐一对比
  --git-base <ref>       基线 ref（默认 CI_MERGE_REQUEST_DIFF_BASE_SHA / HEAD~1）
  --git-head <ref>       新版 ref（默认 CI_COMMIT_SHA / HEAD）
  --cwd <dir>            Git 仓库目录（默认当前工作目录）
  --out <html>           输出 HTML 变更报告
  --json <json>          输出结构化 JSON diff
  --junit <xml>          输出 JUnit XML（与门禁结果一致，供 GitLab MR 测试视图）
  --markdown-summary <md> 输出 Markdown 变更摘要（供 GitLab MR 评论）
  --version              输出版本号
  --fail-on-change       有任何变更即返回退出码 1
  --max-add <n> / --max-del <n> / --max-chg <n>   变更数量门禁阈值
  --ignore-layout        忽略 Position/SID/ZOrder 等布局属性
  --hide-unchanged       仅渲染有变更的对象
  --min-confidence <0..100>  解析可信度低于阈值时门禁失败（退出码 3）
  --summary              终端打印差异明细`);
    return 0;
  }
  showUnchanged = !a["hide-unchanged"];
  optShowUnchanged = showUnchanged;
  const opt = { ignoreLayout: !!a["ignore-layout"] };
  let pairs = [];
  if (a.git) {
    const baseRef = a["git-base"] || process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA || "HEAD~1";
    const headRef = a["git-head"] || process.env.CI_COMMIT_SHA || "HEAD";
    const changed = git(["diff", "--name-only", "--diff-filter=ACMR", baseRef, headRef], cwd).toString("utf8")
      .split(/\r?\n/).filter(f => /\.(slx|mdl)$/i.test(f.trim())).map(f => f.trim());
    if (!changed.length) {
      console.log(`[modelDiff] ${baseRef}..${headRef} 之间无 .slx / .mdl 模型变更`);
      if (a.out) fs.writeFileSync(a.out, buildHtmlReport([], `Git ${baseRef}..${headRef}：无模型变更`));
      if (a.json) fs.writeFileSync(a.json, JSON.stringify({ baseRef, headRef, results: [] }, null, 2));
      if (a.junit) fs.writeFileSync(a.junit, buildJUnit([]));
      if (a["markdown-summary"]) fs.writeFileSync(a["markdown-summary"], `## modelDiff 模型变更摘要\n\nGit ${baseRef}..${headRef}：无模型变更\n`);
      return 0;
    }
    for (const file of changed) {
      let b, c;
      try { b = git(["show", `${baseRef}:${file}`], cwd); } catch (e) { b = Buffer.alloc(0); }
      try { c = git(["show", `${headRef}:${file}`], cwd); } catch (e) { c = Buffer.alloc(0); }
      pairs.push({ file, baseBuf: b, cmpBuf: c, baseName: `${baseRef}:${file}`, cmpName: `${headRef}:${file}` });
    }
  } else {
    if (!a.base || !a.compare) throw new Error("请指定 --base 与 --compare，或使用 --git 模式（--help 查看用法）");
    pairs.push({ file: path.basename(String(a.compare)), baseBuf: fs.readFileSync(a.base), cmpBuf: fs.readFileSync(a.compare), baseName: a.base, cmpName: a.compare });
  }
  const results = [];
  for (const pair of pairs) {
    // Git 模式下新增 / 重命名的模型在 baseRef 中不存在，按空模型处理（与 cmp 侧对称）
    const base = pair.baseBuf.length ? parseModelBuffer(pair.baseBuf, pair.baseName) : makeModel(pair.baseName);
    const cmp = pair.cmpBuf.length ? parseModelBuffer(pair.cmpBuf, pair.cmpName) : makeModel(pair.cmpName);
    const diff = computeDiff(base, cmp, opt);
    let diagNote = "";
    for (const m of [base, cmp]) {
      diagNote += `${m.name}: ${diagSummary(m)}；`;
      if (m.diag.fallback) diagNote += "使用了正则回退解析，建议核对报告完整性；";
      if (m.diag.unknownTags.size) diagNote += `存在未识别 XML 标签(${[...m.diag.unknownTags].slice(0, 6).join(",")})，可能含未覆盖的 Simulink 特性；`;
    }
    for (const w of diff.warnings.slice(0, 6)) diagNote += w + "；";
    results.push(Object.assign({ diff, diagNote }, pair, { base, cmp }));
  }
  const gate = evaluateGate(a, results);
  const { total, minConf, lowConf, over, failOnChange } = gate;
  console.log(`[modelDiff] 共对比 ${results.length} 个模型 ｜ 新增 ${total.add} · 删除 ${total.del} · 修改 ${total.chg} · 未变 ${total.same}`);
  for (const r of results) {
    console.log(`  - ${r.file}: +${r.diff.stats.add} -${r.diff.stats.del} ~${r.diff.stats.chg} ｜ Base ${diagSummary(r.base)} ｜ Compare ${diagSummary(r.cmp)}`);
    if (r.diff.renames.length) console.log(`    重命名 ${r.diff.renames.length} 项：${r.diff.renames.slice(0, 5).map(x => x.from + " → " + x.to).join("；")}`);
    if (r.diff.warnings.length) console.log(`    ! 诊断提示 ${r.diff.warnings.length} 条：${r.diff.warnings.slice(0, 5).join("；")}`);
    if (a.summary) for (const it of r.diff.items.filter(i => i.status !== "same"))
      console.log(`    ${it.renamed ? "重命名" : ST_LABEL[it.status]}  ${it.path}  ${it.propDiffs.map(p => p.k + ": " + p.old + " → " + p.new).join(" | ")}`);
  }
  const reportMeta = `modelDiff v${VERSION} ｜ ${pairs.length} 个模型 ｜ ` + results.map(r => `${r.file}: Base ${diagSummary(r.base)} / Compare ${diagSummary(r.cmp)}`).join(" ｜ ")
    + (results.some(r => r.diff.warnings.length) ? "\n诊断提示：" + results.flatMap(r => r.diff.warnings).slice(0, 8).join("；") : "");
  if (a.out) { fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true }); fs.writeFileSync(a.out, buildHtmlReport(results, reportMeta)); console.log(`[modelDiff] HTML 报告: ${a.out}`); }
  if (a.json) {
    fs.mkdirSync(path.dirname(path.resolve(a.json)), { recursive: true });
    const out = results.map(r => ({ file: r.file, base: r.baseName, compare: r.cmpName, stats: r.diff.stats,
      diag: { mode: r.base.diag.mode, xmlRoot: r.base.diag.xmlRoot, release: r.base.diag.release,
        layout: r.base.diag.layout, fallback: r.base.diag.fallback,
        unknownTags: [...r.base.diag.unknownTags], confidence: r.base.diag.confidence,
        xmlBlocks: r.base.diag.xmlBlocks, parsedBlocks: r.base.diag.parsedBlocks,
        cmpRelease: r.cmp.diag.release, cmpLayout: r.cmp.diag.layout,
        cmpConfidence: r.cmp.diag.confidence, cmpXmlBlocks: r.cmp.diag.xmlBlocks, cmpParsedBlocks: r.cmp.diag.parsedBlocks },
      renames: r.diff.renames, warnings: r.diff.warnings,
      items: r.diff.items.filter(i => i.status !== "same").map(i => ({ status: i.status, path: i.path, name: i.name,
        type: i.type, category: i.category, renamed: !!i.renamed, moved: !!i.moved, propDiffs: i.propDiffs })) }));
    fs.writeFileSync(a.json, JSON.stringify(out, null, 2)); console.log(`[modelDiff] JSON 结果: ${a.json}`);
  }
  if (a.junit) { fs.mkdirSync(path.dirname(path.resolve(a.junit)), { recursive: true }); fs.writeFileSync(a.junit, buildJUnit(results, gate)); console.log(`[modelDiff] JUnit 结果: ${a.junit}`); }
  if (a["markdown-summary"]) { const p = path.resolve(a["markdown-summary"]); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buildMarkdownSummary(results, reportMeta, gate)); console.log(`[modelDiff] Markdown 摘要: ${a["markdown-summary"]}`); }
  if (lowConf) { console.error(`[modelDiff] 门禁失败：解析可信度低于 ${minConf}%，请核对模型或补充解析器`); return 3; }
  if (failOnChange) { console.error("[modelDiff] 门禁失败：检测到模型变更"); return 1; }
  if (over) { console.error("[modelDiff] 门禁失败：变更数量超过阈值"); return 1; }
  return 0;
}
try { process.exitCode = main(); }
catch (e) { console.error("[modelDiff] 错误:", e.message); process.exitCode = 2; }
