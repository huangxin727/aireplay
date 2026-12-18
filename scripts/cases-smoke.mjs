import {chromium} from 'playwright';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createDesk} from '../dist/learning/desk.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';

const root=await fs.mkdtemp(path.join(tmpdir(),'case-ui-'));
const kb=path.join(root,'kb');
let app,browser;
try{
 await fs.mkdir(kb);
 const messages=['打印尺寸不对','哪种单据？','收费小票','请点击打印设置选择纸张','可以了，谢谢']
   .map((msg,i)=>({msg,time:i,from:i%2===0?1:0,mType:1}));
 await fs.writeFile(path.join(root,'message_1.json'),JSON.stringify({demo:messages}));
 app=await createDesk(kb,path.join(root,'drafts'),root);
 const url=await app.listen({host:'127.0.0.1',port:0});
 browser=await chromium.launch({channel:'msedge',headless:true});
 const p=await browser.newPage();p.setDefaultTimeout(8000);
 p.on('dialog',dialog=>dialog.accept());
 await p.goto(url+'/quality/cases');
 const back=p.getByRole('link',{name:'返回控制台'});
 assert.equal(await back.getAttribute('href'),'http://127.0.0.1:3000/console');
 for(const width of [375,1280]){
  await p.setViewportSize({width,height:720});
  await p.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
  const bounds=await back.boundingBox();
  assert.ok(bounds&&bounds.y>=0&&bounds.y<55);
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 }
 await p.selectOption('#risk','疑似冲突');
 await p.locator('#showAll').click();
 await p.locator('#report summary').first().click();
 assert.ok(await p.locator('#learning').isVisible());
 const fields=p.locator('article > div:last-child textarea');
 const form=['打印尺寸不对','电脑收费端','检查纸张尺寸','操作手册打印章'];
 for(const [i,v] of form.entries())await fields.nth(i).fill(v);
 const click=async name=>{
  const [response]=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/review')),p.getByRole('button',{name,exact:true}).click()]);
  assert.equal(response.status(),200,await response.text());
 };
 let protectedEdit=false;
 p.removeAllListeners('dialog');
 p.once('dialog',async d=>{protectedEdit=d.type()==='beforeunload';await d.dismiss()});
 await back.click({noWaitAfter:true});
 await p.waitForTimeout(250);
 assert.ok(protectedEdit);
 assert.equal(await fields.first().inputValue(),form[0]);
 p.on('dialog',dialog=>dialog.accept());
 await click('保存草稿');
 await p.reload();assert.equal(await fields.first().inputValue(),form[0]);
 await click('不采用');
 await p.selectOption('#progress','reject');
 await click('恢复待审核');
 await p.selectOption('#progress','pending');
 await click('核准并发布');
 await p.reload();assert.equal(await p.locator('section:visible').count(),0);
 assert.equal((await loadKnowledgeDirectory(kb)).filter(t=>t.reviewedCase).length,1);
 await p.selectOption('#progress','approved');
 await click('停用本批次');
 assert.equal((await loadKnowledgeDirectory(kb)).length,0);
 console.log('隔离审核页验证通过，保存、刷新、拒绝、恢复、发布复测和停用正常');
}finally{
 await browser?.close();await app?.close();await fs.rm(root,{recursive:true,force:true});
}
