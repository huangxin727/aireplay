import fs from 'node:fs';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
process.chdir('drafts/trace-seventh');
const json=f=>JSON.parse(fs.readFileSync(f+'.json','utf8'));
const data=f=>new Map(fs.readFileSync(f+'.jsonl','utf8').trim().split('\n').map(s=>{const x=JSON.parse(s);return [x.id,x]}));
const after=process.argv.includes('--after');
const first=after?'after':'blind',second=after?'afterread':'reread';
const a=data(first),b=data(second);
const meta=json(first+'.meta'),repeat=json(second+'.meta');
for(const k of ['src','kb','vision','sample','model'])assert.equal(meta[k],repeat[k]);
assert.ok(!repeat.reusedVision);
assert.equal(b.size,40);
const hits={
 Ti0:/暂无数据|列表为空|空列表/,Ti3:/关联入库单|采购入库/,Ti4:/上传失败/,Ti8:/验证率/,Ti12:/处理[中]|最终处理结果/,
 Ti14:/在库/,Ti17:/勾选|码上放心入库/,Ti18:/暂未提交|未提交入库|已完成导入/,Ti26:/暂无患者|搜索患者/,Ti27:/已采[集]?[:： ]*5/,
 Ti28:/API服务|任务中心/i,Ti34:/库存/,Ti36:/已绑定/,Ti37:/重复/,Ti40:/自验证率|11\.13/,Ti45:/医保码/,
 Ti50:/中包装/,Ti52:/未授权|授权AppKey|API服务/i,Ti57:/appkey/i,Ti64:/上传失败/,Ti65:/未验证/,
 Ti68:/标识码|前7位/,Ti73:/追溯码|药品编码/,Ti75:/草稿/,Ti76:/处理中/,Ti77:/无需采集/,Ti78:/部分成功|流向重复/,Ti79:/小包装/
};
const info=v=>[v.state,v.pageTitle,v.errorText,v.popupErrorText,v.summary,...Object.values(v.trace??{}),...v.visibleActions??[]].join(' ').replace(/\s/g,'');
const rows=json('cases').filter(c=>c.img).map(({id,img})=>{
 const x=a.get(id),y=b.get(id);assert(x.vis&&y.vis&&x.visual&&y.visual,id);
 const v=x.visual,w=y.visual;
 return {id,img,traceEqual:isDeepStrictEqual(v.trace,w.trace),either:!!(v.trace||w.trace),terminalEqual:v.terminal===w.terminal,actionEqual:x.action===y.action,
 conflictEqual:v.conflict===w.conflict,anchor:hits[img]?.source,visible:hits[img]?[v,w].map(z=>hits[img].test(info(z))):undefined};
});
const n=f=>rows.filter(f).length;
const stats={images:rows.length,actionEqual:n(r=>r.actionEqual),terminalEqual:n(r=>r.terminalEqual),conflictEqual:n(r=>r.conflictEqual),traceEither:n(r=>r.either),traceEqualWithEvidence:n(r=>r.either&&r.traceEqual),anchors:n(r=>r.anchor),first:n(r=>r.visible?.[0]),repeat:n(r=>r.visible?.[1]),both:n(r=>r.visible?.every(Boolean)),traceChanges:rows.filter(r=>!r.traceEqual).map(r=>r.id),misses:rows.filter(r=>r.visible&&!r.visible.every(Boolean)).map(r=>r.id)};
console.log(stats);
fs.writeFileSync(after?'stability-after.json':'stability.json',JSON.stringify({stats,rows},null,2));