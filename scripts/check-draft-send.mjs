// npm run build && node scripts/check-draft-send.mjs
// 只访问随机端口上的本地测试台和模拟七鱼页面，不启动登录或巡检。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {loadConfig} from '../dist/config/env.js';
import {QiyuWorkbenchRpa} from '../dist/rpa/qiyuWorkbenchRpa.js';
import {RpaRuntimeController} from '../dist/rpa/runtimeState.js';
import {startConsoleServer} from '../dist/rpa/consoleServer.js';
import {InMemorySessionStore} from '../dist/store/memoryStore.js';

const config=loadConfig();
Object.assign(config.console,{authPassword:'',allowRemote:false,enableCaseDesk:false,stateFile:'',metricsFile:'',alertWebhookUrl:''});
config.session.debounceMs=0;
config.vision.enabled=false;
config.kb.enabled=false;
const store=new InMemorySessionStore();
const runtime=new RpaRuntimeController(config,store);
let images;
const rpa=new QiyuWorkbenchRpa({config,runtime,store,orchestrator:{
  async decide(){return {action:'reply',replyText:'请补充完整截图',source:'clarify',hits:[],replyImages:images}},
  recordExchange(){},
}});
const directory=await fs.mkdtemp(path.join(os.tmpdir(),'draft-send-'));
const png=path.join(directory,'mock.png');
const app=await startConsoleServer(runtime,0,'127.0.0.1',{sendDraft:(...args)=>rpa.sendPendingDraft(...args)});
let browser;
try {
  const base='http://127.0.0.1:'+app.server.address().port;
  await fs.writeFile(png,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=','base64'));
  browser=await chromium.launch({channel:process.env.PW_CHANNEL||'chrome',headless:true});
  const ctx=await browser.newContext();
  rpa.context=ctx;
  const chat=await ctx.newPage(),ui=await ctx.newPage();
  chat.setDefaultTimeout(3000);
  ui.setDefaultTimeout(7000);
  const errors=[];
  ui.on('pageerror',e=>errors.push(e.message));
  await ctx.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base)return route.abort();
    if(url.pathname!=='/chat/')return route.continue();
    return route.fulfill({contentType:'text/html',body:`<!doctype html><meta charset="utf-8">
      <div class="chat-header"><span class="title">New</span></div>
      <div id="chat-view"><div class="msg msg-left"><div class="msg-bubble">如何操作</div></div>
      <div class="msg msg-left"><div class="msg-bubble"><img width="100" height="100" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="></div></div></div>
      <div contenteditable="true" id="editor"></div>
      <button class="ant-btn-primary ant-btn-compact-first-item" id="submit" disabled>发送</button>
      <input type="file" accept="image/*" id="upload">
      <script>
        let value='';
        const log=document.getElementById('chat-view');
        editor.oninput=e=>{if(e.isTrusted){value=editor.innerText;submit.disabled=!value}};
        submit.onclick=()=>{
          const el=document.createElement('div'); el.className='msg msg-right';
          el.innerHTML='<div class="msg-bubble"></div>';el.firstChild.textContent=value;
          log.append(el);editor.textContent='';submit.disabled=true;
        };
        upload.onchange=()=>{if(upload.files.length)log.insertAdjacentHTML('beforeend','<div class="msg msg-right"><div class="msg-bubble"><img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="></div></div>')};
      </script>`});
  });
  for(const [id,mode,edited] of [[1,'dry_run',false],[2,'dry_run',true],[3,'paused',false],[4,'dry_run',false]]){
    runtime.setMode('dry_run');
    images=edited?[png]:undefined;
    await chat.goto(base+'/chat/?id='+id);
    runtime.updateAgentStatus('online','在线');
    const {frame,input}=await rpa.resolveChatFrame(chat);
    await rpa.processActiveSession(chat,frame,input,true);
    assert.equal(await chat.locator('.msg-right').count(),0);
    if(id===4)await chat.evaluate(()=>{
      document.getElementById('submit').addEventListener('click',()=>{
        document.querySelector('.msg-right').dataset.status='failed';
      });
    });
    runtime.setMode(mode);
    await ui.goto(base+'/console');
    const row=ui.locator('#sessionsBody tr').filter({hasText:'session-'+id});
    if(edited){
      await row.getByText('编辑草稿').click();
      await ui.locator('.draft-textarea:visible').fill('已核实\n请看操作图');
    }
    const response=ui.waitForResponse(r=>r.url().endsWith('/api/session/send-draft'));
    if(edited)await ui.getByText('确认发送给客户',{exact:true}).click();
    else await row.getByText('确认发送',{exact:true}).click();
    const result=await (await response).json();
    if(id===4){
      assert.equal(result.ok,false);
      assert.match(result.error,/发送失败/);
      await row.locator('.draft-error').filter({hasText:'发送失败'}).waitFor();
      const draft=runtime.getSessionDetail('session-4').pendingDraft;
      assert.match(draft.sendError,/发送失败/);
      assert.equal((await rpa.sendPendingDraft('session-4',draft.text,draft.createdAt)).ok,false);
      assert.equal(await chat.locator('.msg-right').count(),1);
      console.log('七鱼报错保留草稿、提示失败并拦截重复提交 通过');
      continue;
    }
    assert.equal(result.ok,true,result.error);
    assert.equal(result.imageCount,edited?1:0);
    assert.equal(await chat.locator('.msg-right').count(),edited?2:1);
    assert.equal((await chat.locator('.msg-right .msg-bubble').first().textContent()).trim(),edited?'已核实\n请看操作图':'请补充完整截图');
    assert.equal(runtime.getSessionDetail('session-'+id).pendingDraft,undefined);
    await row.getByText('确认发送',{exact:true}).waitFor({state:'detached'});
    assert.deepEqual(errors,[]);
    console.log(mode,edited?'编辑发送图文':'快捷发送文字','通过');
  }
} finally {
  await browser?.close();
  await app.close();
  await fs.rm(directory,{recursive:true,force:true});
}
