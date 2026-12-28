import test from 'node:test';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { QiyuWorkbenchRpa } from '../src/rpa/qiyuWorkbenchRpa.js';
import { readQiyuSidebar } from '../src/rpa/qiyuSidebar.js';

// node --import tsx scripts/qiyu-load-test.ts dry_run (或 auto)
// 浏览器强制离线，模型、客户、回执均为本地模拟。每轮同时到达。
const mode = process.argv[2];
assert.ok(mode === 'dry_run' || mode === 'auto');
// --media 使用 FFmpeg 生成合成录屏与音轨。识别接口模拟等待，图片转换与录屏解码走正式实现。
const media = process.argv.includes('--media');
const clip = media ? execFileSync(process.env.FFMPEG_PATH || 'ffmpeg',[
  '-loglevel','error','-f','lavfi','-i','testsrc2=size=320x240:rate=5:duration=2',
  '-f','lavfi','-i','sine=frequency=800:duration=2','-c:v','libx264','-pix_fmt','yuv420p',
  '-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1',
],{windowsHide:true}).toString('base64') : '';
const scenarios = media ? [[15,750,9]] : [[1,750,0],[8,750,0],[24,750,0],[12,750,6],[8,5000,0]];
if(process.argv.includes('--stress')) scenarios.push([60,750,0],[100,750,0]);
for (const [n,delay,images] of scenarios) {
test(mode + ' 客户 ' + n + ' 文字延迟 ' + delay + ' 截图数 ' + images, async t => {
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  assert.ok(browser, '需要本地 Chromium 或 Chrome');
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  await page.route('**/*', route => route.fulfill({contentType:'text/html;charset=utf-8', body:`
    <style>
      body { margin: 50px 0 0 120px; width: 280px; }
      #unified-sidebar { height: 260px; overflow-y: auto; border: 1px solid #ccc; }
      header { height: 30px; line-height: 30px; font-weight: bold; }
      .row { height: 58px; cursor: pointer; }
      .dot { display: inline-block; width: 14px; height: 14px; background: rgb(220, 50, 50); color: #fff; }
      main { position: absolute; left: 500px; top: 80px; }
    </style>
    <aside id="unified-sidebar">
      <header>会话中(${n})</header>
      <div id="active-rows"></div>
      <header>已离线(2)</header>
      <div class="row" data-session-id="901">离线诊所A<br>旧消息 10:00</div>
      <div class="row" data-session-id="902">离线诊所B<br>旧消息 10:01</div>
    </aside>
    <main>
      <div class="chat-header"><div class="title"></div></div>
      <div class="msg-list"></div>
      <textarea></textarea>
      <button>发送</button>
    </main>
    <script>
      const count = ${n};
      function attachments(id){
        const group=id%5;
        const video='<div class="msg-video" data-video-url="data:video/mp4;base64,${clip}"></div>';
        const sound='<div class="msg-voice" data-voice-url="data:audio/wav;base64,UklGRmRlbW8="></div>';
        const image='<img width="120" height="100" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">';
        if(!${media})return id<=${images}?image:'';
        return [ '', video, sound, image, sound+image+video ][group];
      }
      const box = document.getElementById('active-rows');
      box.innerHTML = Array.from({ length: count }, (_, idx) => {
        const id = idx + 1;
        const name = (id === 2 || id === count) ? '微信用户' : '诊所客户' + id;
        // 最后一条模拟侧栏无 data-session-id，仅点击后通过 URL 暴露真实 sessionId
        const attr = (id === 2 || id === count) ? '' : ' data-session-id="' + id + '"';
        return '<div class="row" data-real-id="' + id + '"' + attr + '>' + name + '<br>咨询问题' + id + ' 15:' + String((10 + idx)%60).padStart(2, '0') + '<span class="dot">1</span></div>';
      }).join('');
      function openChat(id) {
        const name = (id === 2 || id === count) ? '微信用户' : '诊所客户' + id;
        history.replaceState(null, '', '/chat/?id=' + id);
        document.querySelectorAll('#active-rows .row').forEach((r) => r.classList.toggle('active', Number(r.dataset.realId) === id));
        document.querySelector('.title').textContent = name;
        document.querySelector('.msg-list').innerHTML =
          '<div class="msg msg-left" data-msg-id="m-' + id + '"><div class="msg-bubble">咨询问题' + id + attachments(id) + '</div></div>';
        document.querySelector('textarea').value = '';
      }
      box.onclick = (e) => {
        const row = e.target.closest('.row');
        if (row) openChat(Number(row.dataset.realId));
      };
      window.out=[];
      const responses={};
      const oldOpen=openChat;
      openChat=function(id){
        oldOpen(id);
        if(responses[id])document.querySelector('.msg-list').insertAdjacentHTML('beforeend',responses[id]);
      };
      document.querySelector('button').onclick=()=>{
        const id=Number(new URL(location.href).searchParams.get('id'));
        const text=document.querySelector('textarea').value;
        window.out.push({id,text,time:Date.now()});
        responses[id]='<div class="msg msg-right" data-msg-id="s-'+id+'"><div class="msg-bubble">'+text+'</div></div>';
        document.querySelector('.msg-list').insertAdjacentHTML('beforeend',responses[id]);
        document.querySelector('textarea').value='';
      };
      openChat(1);
      // 模拟坐席已把左侧列表滚到最底部（「会话中(${n})」标题完全滚出视口上方，底部露出「已离线(2)」）
      const sb = document.getElementById('unified-sidebar');
      sb.scrollTop = sb.scrollHeight;
    </script>`}));
  await page.goto('https://example.invalid/chat/?id=1');

  assert.equal((await readQiyuSidebar(page.mainFrame())).rows.length,n);
  const cfg = loadConfig();
  cfg.vision.enabled=true;
  cfg.rpa.autoOnline=false;
  Object.assign(cfg.console, {stateFile:'', dbFile:'',metricsFile:'', alertWebhookUrl:''});
  cfg.session.debounceMs = 2500;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  runtime.setMode(mode);
  let pictures=0, voices=0, videos=0, jpegCount=0, speechCalls=0;
  if(media)cfg.asr.enabled=true;
  const drafts: Array<{id:number;text:string;time:number}>=[];
  const record=runtime.recordPendingDraft.bind(runtime);
  runtime.recordPendingDraft=(sid,title,draft)=>{
    record(sid,title,draft);
    drafts.push({id:Number(sid.slice(8)),text:draft.text,time:Date.now()});
  };
  store.setHumanTakeover('session-old-wx', true);
  runtime.upsertSession('session-old-wx', { title: '微信用户', status: 'human' });

  const rpa = new QiyuWorkbenchRpa({
    config: cfg,
    store,
    runtime,
    transcribeAudio: async () => {
      speechCalls++;
      await new Promise(r=>setTimeout(r,1500));
      return '模拟转写';
    },
    orchestrator: {
      decide: async ({ userText, expectedImages,images:inputImages }: { userText: string; expectedImages:number; images?:string[] }) => {
        if(userText.includes('[客户语音转文字]: 模拟转写'))voices++;
        if(userText.includes('[客户录屏抽帧') && userText.includes('[录屏语音转文字]: 模拟转写'))videos++;
        jpegCount+=inputImages?.filter(s=>s.startsWith('data:image/jpeg;base64,')).length??0;
        if(expectedImages) pictures++;
        await new Promise((r) => setTimeout(r,expectedImages?5000:delay));
        return { action: 'reply', source: 'kb_rag_llm', hits: [], replyText: '草稿:' + userText.split('\n')[0] };
      },
      recordExchange() {},
    },
  } as any);
  const api = rpa as any;
  api.resolveWorkbenchPage = () => page;
  api.ensureOnlineStatus = async () => {};
  if(!media)api.fetchImagesAsDataUrls=async()=>['data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='];

  const start=Date.now();
  let sent:typeof drafts=[];
  let rounds=0, doneAt=0;
  for (;Date.now()-start < 180000;rounds++) {
    await api.scanOnce(page);
    sent=await page.evaluate(()=>(window as any).out);
    const completed=mode==='dry_run'?drafts:sent;
    if(completed.length>=n && ++doneAt>=3)break;
    const fast=api.hasBacklog||api.decisions.hasActive()||api.debounce.hasPending();
    await new Promise(r=>setTimeout(r,api.nextPollDelay?.(1500)??(fast?400:1500)));
  }
  const out=mode==='dry_run'?drafts:sent;
  const times=out.map(s=>Math.round((s.time-start)/100)/10);
  const valid=new Set(out.filter(s=>s.text==='草稿:咨询问题'+s.id && s.id>=1 && s.id<=n).map(s=>s.id));
  const confirmed=Array.from({length:n},(_,i)=>runtime.getSessionDetail('session-'+(i+1)))
    .filter(s=>mode==='dry_run'?s?.pendingDraft:s?.replyCount===1).length;
  const result={mode,n,delay,images,pictures,voices,videos,jpegCount,speechCalls,rounds,times,confirmed,
    textOnly:media?out.filter(s=>s.id%5===0).map(s=>Math.round((s.time-start)/100)/10):undefined,sent:sent.length,missing:n-valid.size,
    duplicates:out.length-new Set(out.map(s=>s.id)).size,wrong:out.filter(s=>s.text!=='草稿:咨询问题'+s.id).length};
  console.log('BENCH',JSON.stringify(result));
  assert.equal(sent.length,mode==='auto'?n:0);
  assert.equal(valid.size,n);
  assert.equal(out.length,n);
  assert.equal(confirmed,n);
  assert.equal(pictures,images);
  if(media)assert.deepEqual({voices,videos,jpegCount,speechCalls},{voices:6,videos:6,jpegCount:15,speechCalls:12});
  const metrics=runtime.getSnapshot().responsePerformance;
  assert.equal(metrics.samples,n);
  assert.equal(metrics.confirming,mode==='dry_run'?n:0);
  assert.equal(metrics.queued+metrics.running+metrics.ready+metrics.merging+metrics.reading+metrics.delivering,0);
});
}
