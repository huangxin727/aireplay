import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { QiyuWorkbenchRpa } from '../src/rpa/qiyuWorkbenchRpa.js';
import { readQiyuSidebar } from '../src/rpa/qiyuSidebar.js';

test('七鱼多会话巡检和确认发送使用同一个实时会话列表', async t => {
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  await page.route('**/*', route => route.fulfill({contentType:'text/html; charset=utf-8', body:`
    <style>
      body{margin:50px 0 0 120px;width:280px}
      header{height:28px}
      .row{height:60px;cursor:pointer}
      .dot{display:inline-block;width:14px;height:14px;background:rgb(20,180,109)}
      main{position:absolute;left:500px;top:80px}
    </style>
    <header>会话中(3)</header>
    <aside>
      <div class="row active" data-session-id="1">甲诊所<br>问题一 15:42:26</div>
      <div class="row" data-session-id="2">同名诊所<br>[图片] 15:42:57</div>
      <div class="row" data-session-id="3">同名诊所<br>问题三 15:42:58<span class="dot">1</span></div>
    </aside>
    <header>已离线(1)</header>
    <div class="row" data-session-id="4">旧会话<br>问题四 15:43:00</div>
    <main><div class="chat-header"><div class="title"></div></div>
      <div class="msg-list"></div><textarea></textarea><button>发送</button>
    </main>
    <script>
      window.sent = [];
      function render(id) {
        document.querySelector('.title').textContent = id == 1 ? '甲诊所' : '同名诊所';
        document.querySelector('.msg-list').innerHTML =
          '<div class="msg msg-right"><div class="msg-bubble">上次方案<span class="time">'+Date.now()+'</span></div></div>'+
          '<div class="msg msg-left" data-msg-id="q'+id+'"><div class="msg-bubble">'+
          (id == 2 && window.extra ? '还有补充' : '咨询问题'+id)+'</div></div>';
        document.querySelector('textarea').value = '';
      }
      render(1);
      document.querySelector('aside').onclick = e => {
        const row = e.target.closest('.row'), id = row.dataset.sessionId;
        if (!id || row.dataset.busy) return;
        document.querySelector('.active').classList.remove('active');
        row.classList.add('active');
        history.replaceState(null,'','/chat/?id='+id);
        setTimeout(()=>render(id), Number(row.dataset.delay || 0));
      };
      document.querySelector('button').onclick = () => {
        const text = document.querySelector('textarea').value;
        window.sent.push([location.search,text]);
        document.querySelector('.msg-list').insertAdjacentHTML('beforeend',
          '<div class="msg msg-right"><div class="msg-bubble">'+text+'</div></div>');
      };
    </script>`}));
  await page.goto('https://example.invalid/chat/?id=1');
  const frame = page.mainFrame();
  const cfg = loadConfig();
  Object.assign(cfg.console, {stateFile:'', metricsFile:'', alertWebhookUrl:''});
  cfg.session.debounceMs = 0;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  runtime.setMode('dry_run');
  const rpa = new QiyuWorkbenchRpa({config:cfg, runtime, store, orchestrator:{
    decide:async ({userText}: {userText:string}) => ({action:'reply',source:'clarify',hits:[],replyText:'回复'+userText}),
    recordExchange(){},
  }} as any);
  const internals = rpa as any;
  internals.resolveWorkbenchPage = () => page;
  internals.ensureOnlineStatus = async () => {};
  const scan = () => internals.scanOnce(page);
  const initial = await readQiyuSidebar(frame);
  assert.deepEqual(initial.rows.map(r => r.sessionId), ['session-1','session-2','session-3']);
  assert.deepEqual(initial.rows.map(r => r.hasUnread), [false,false,true]);
  await scan();
  await scan();
  assert.match(page.url(), /id=3$/);
  await scan();
  assert.match(page.url(), /id=2$/);
  for (const id of [1,2,3]) {
    assert.equal(runtime.getSessionDetail('session-'+id)?.pendingDraft?.visitorText,'咨询问题'+id);
  }

  // 两行同时变化，第二行只变了图片时间。第一行被点击不应消费另一行的变化。
  await page.evaluate(() => {
    document.querySelector('[data-session-id="1"]')!.innerHTML = '甲诊所<br>新问题 15:43:01';
    document.querySelector('[data-session-id="3"]')!.innerHTML = '同名诊所<br>[图片] 15:42:59';
  });
  await scan();
  assert.match(page.url(), /id=1$/);
  await scan();
  assert.match(page.url(), /id=3$/);
  // 始终在线。切回时历史客服气泡晚一轮挂载，客户本轮消息实际没有变化。
  const draft = runtime.getSessionDetail('session-3')!.pendingDraft!;
  cfg.session.debounceMs = 2500;
  const history = await page.locator('.msg-right').evaluate(el => {
    const html = el.outerHTML;
    el.remove();
    return html;
  });
  await scan();
  assert.equal(runtime.getSessionDetail('session-3')?.aiStage, 'debouncing');
  await page.locator('.msg-list').evaluate((el, html) => el.insertAdjacentHTML('afterbegin', html), history);
  await scan();
  assert.equal(runtime.getSessionDetail('session-3')?.aiStage, 'draft_ready');
  assert.equal(runtime.getSessionDetail('session-3')?.pendingDraft?.createdAt, draft.createdAt);
  cfg.session.debounceMs = 0;
  const before = (await readQiyuSidebar(frame)).rows.find(row => row.sessionId === 'session-2')!;
  await page.evaluate(() => {
    const row = document.querySelector('[data-session-id="2"]')!;
    row.innerHTML = '同名诊所<br>[图片] 15:42:58';
    document.querySelector('aside')!.prepend(row);
  });
  assert.notEqual((await readQiyuSidebar(frame)).rows[0].snapshot, before.snapshot);
  assert.equal((await readQiyuSidebar(frame,before.key)).clicked,true);
  assert.match(page.url(), /id=2$/);

  // 确认发送时同名会话发生重排，地址比正确气泡先挂载，客服时间也会重新渲染。
  await page.evaluate(() => {
    const target = document.querySelector('[data-session-id="3"]')!;
    target.setAttribute('data-delay','700');
    document.querySelector('aside')!.prepend(target);
  });
  const result = await rpa.sendPendingDraft('session-3','确认回复',draft.createdAt);
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(await page.evaluate(() => (window as any).sent),[['?id=3','确认回复']]);
  assert.equal(await internals.activateSessionInSidebar(page,frame,'session-4','旧会话'),false);

  // 没有编号且同名、同预览时拒绝猜测。切换未生效也不能记为已读。
  await page.evaluate(() => {
    const rows = document.querySelectorAll<HTMLElement>('.row');
    for (const row of rows) {
      if (row.dataset.sessionId === '2' || row.dataset.sessionId === '3') {
        row.removeAttribute('data-session-id');
        row.innerHTML = '同名诊所<br>相同预览 15:45:00';
      }
    }
  });
  const ambiguous = await readQiyuSidebar(frame);
  assert.equal((await readQiyuSidebar(frame, ambiguous.rows[0].key)).clicked,false);
  assert.equal(await internals.activateSessionInSidebar(page,frame,'session-2','同名诊所'),false);
  await page.evaluate(() => {
    const rows = document.querySelectorAll<HTMLElement>('aside .row');
    rows[0].dataset.sessionId = '3';
    rows[1].dataset.sessionId = '2';
    rows[1].dataset.busy = '1';
    rows[1].innerHTML = '同名诊所<br>新的问题<span class="dot">1</span>';
  });
  const previous = internals.sidebarRowSnapshots.get('session-2');
  assert.equal(await internals.clickNextUnreadSession(page,frame), false);
  assert.equal(internals.sidebarRowSnapshots.get('session-2'), previous);
  await page.locator('[data-session-id="2"]').evaluate(el => el.removeAttribute('data-busy'));
  internals.sidebarAttempts.set('session-2',Date.now()-4000);
  assert.equal((await internals.clickNextUnreadSession(page,frame)).opened, 'session-2');

  // 正在防抖的客户不能占住整个工作台，另一条会话也能在防抖到期后重新进入。
  cfg.session.debounceMs = 2000;
  await page.evaluate(() => {
    (window as any).extra = true;
    document.querySelector('.msg-left .msg-bubble')!.textContent = '还有补充';
    document.querySelector('[data-session-id="1"]')!.innerHTML = '甲诊所<br>收到新消息 15:47:04';
  });
  await scan();
  assert.equal(runtime.getSessionDetail('session-2')?.aiStage,'debouncing');
  const oldDraft = runtime.getSessionDetail('session-2')!.pendingDraft!;
  assert.match((await rpa.sendPendingDraft('session-2','过时回复',oldDraft.createdAt)).error!,/新消息/);
  assert.match(page.url(),/id=1$/);
  cfg.session.debounceMs = 0;
  await scan();
  assert.match(page.url(),/id=2$/);
  assert.equal(runtime.getSessionDetail('session-2')?.pendingDraft?.visitorText,'还有补充');
  assert.deepEqual(await page.evaluate(() => (window as any).sent),[['?id=3','确认回复']]);
  await page.evaluate(() => history.replaceState(null,'','/login'));
  assert.match((await rpa.sendPendingDraft('session-2','旧版',0)).error!,/未登录/);
});

test('会话上下文分开保留同文图片，补齐迟到的截图并刷新原图链接', () => {
  const cfg = loadConfig();
  Object.assign(cfg.console, {stateFile:'', metricsFile:'', alertWebhookUrl:''});
  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  const sid = 'session-42';
  const notice = {role:'system' as const, text:'用户进入'};
  const staff = {role:'staff' as const, text:'老师，这是什么时候的单据？'};
  const photo = (url:string, messageId?:string) => ({
    role:'visitor' as const, text:'[发送了 1 张图片]', images:[url], messageId,
  });
  const first = photo('https://example.invalid/a.jpg?expires=1');
  const second = photo('https://example.invalid/b.jpg');
  const third = photo('https://example.invalid/b.jpg','third');
  const fourth = photo('https://example.invalid/b.jpg','fourth');
  const messages = () => runtime.getSessionDetail(sid)!.messages;
  runtime.syncDomTimeline(sid,'测试',[notice,staff]);
  runtime.syncDomTimeline(sid,'测试',[notice,first,second,third,fourth,staff]);
  const updated = photo('https://example.invalid/a.jpg?expires=2');
  for(let i=0;i<3;i++)runtime.syncDomTimeline(sid,'测试',[notice,updated,second,third,fourth,staff]);
  assert.deepEqual(messages().map(m=>m.role),['system','visitor','visitor','visitor','visitor','staff']);
  assert.deepEqual(messages().flatMap(m=>m.images||[]),[updated,second,third,fourth].flatMap(m=>m.images));
  assert.deepEqual(messages().slice(-3,-1).map(m=>m.messageId),['third','fourth']);
  runtime.syncDomTimeline(sid,'测试',[notice,updated,second,third,fourth,staff, {role:'visitor',text:'请看',messageId:'caption'}]);
  runtime.syncDomTimeline(sid,'测试',[{role:'visitor',text:'请看 [+1张图片]',messageId:'caption',images:['c.jpg']}]);
  assert.equal(messages().length,7);
  assert.deepEqual(messages().at(-1)?.images,['c.jpg']);
});

test('图片在历史记录之后、人工回复之前显示，反复巡检不丢图，控制台可定位最新客户图',async t=>{
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
  t.after(()=>browser.close());
  const page = await browser.newPage({offline:true});
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const cfg = loadConfig();
  Object.assign(cfg.console, {stateFile:'', metricsFile:'', alertWebhookUrl:''});
  cfg.session.debounceMs = 3000;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg,store);
  runtime.setMode('dry_run');
  const rpa = new QiyuWorkbenchRpa({config:cfg, store, runtime} as any);
  await page.route('**/*',route=>route.fulfill({contentType:'text/html;charset=utf-8',body:`
    <div class="chat-header"><div class="title">测试诊所</div></div>
    <div class="msg-list">
      <div class="msg msg-left">怎么做？</div>
      <div class="msg msg-right">请先确认药品档案</div>
      <div class="msg msg-right">系统关闭</div>
      <div class="msg msg-right">用户进入</div>
      <div class="msg msg-left" data-msg-id="a"><div class="msg-bubble"><img width="90" height="80" src="${gif}"></div></div>
      <div class="msg msg-left">？？</div>
    </div>
    <textarea></textarea>`}));
  await page.goto('https://example.invalid/chat/?id=55');
  const sid = 'session-55';
  const poll = () => rpa['processActiveSession'](page,page.mainFrame(),page.locator('textarea'),false);
  const read = () => runtime.getSessionDetail(sid)!.messages;
  await poll();
  assert.equal(read()[0].text,'怎么做？');
  assert.equal(read()[3].text,'用户进入');
  assert.deepEqual(read()[4].images,[gif]);
  assert.equal(read()[5].text,'？？');
  runtime.setSessionTakeover(sid,true,'人工跟进');
  await page.locator('.msg-list').evaluate((el,url)=>el.insertAdjacentHTML('beforeend',
    '<div class="msg msg-left" data-msg-id="b"><img class="avatar" width="80" height="80" src="'+url+'"><img width="80" height="80" src="'+url+'"></div>'+
    '<div class="msg msg-right">老师，这是什么时候的单据？</div>'),gif);
  await poll();
  assert.equal(read().length,8);
  assert.equal(read()[6].messageId,'b');
  assert.deepEqual(read()[6].images,[gif]);
  assert.equal(read()[7].role,'staff');
  await poll();
  assert.equal(read().length,8);

  const html = await (await import('node:fs/promises')).readFile('src/rpa/console.html','utf8');
  const helpers=html.slice(html.indexOf('function esc(s)'),html.indexOf('function formatUptime'));
  await page.setContent('<body></body>');
  await page.addScriptTag({content:helpers});
  await page.evaluate(messages=>{
    const ui=window as any;
    document.body.innerHTML=ui.customerPhotoNav(messages)+'<div class="ctx-list">'+
      messages.map(m=>'<div class="ctx-'+m.role+'">'+ui.contextImages(m)+'</div>').join('')+'</div>';
  },read());
  await page.getByRole('button',{name:'定位最新客户图片（共 2 张）'}).click({timeout:3000});
  assert.equal(await page.locator('.ctx-visitor img').count(),2);
  assert.equal(await page.locator('.ctx-visitor a').last().evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.locator('.ctx-visitor img').last().evaluate((el:HTMLImageElement)=>el.naturalWidth),1);
});

test('滚动列表八位同名客户依次入站，慢模型不影响其余客户抓取和确认发送', async t => {
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  await page.route('**/*', route => route.fulfill({contentType:'text/html;charset=utf-8', body:`
    <style>
    body {margin:50px 0 0 120px;width:280px}
    header{height:28px}
    #list{height:148px;overflow-y:auto}
    #track{height:544px;position:relative}
    .row{height:68px;width:100%;position:absolute}
    main{position:absolute;left:500px;top:80px}
    </style>
    <aside><header>会话中(8)</header><div id="list"><div id="track"></div></div>
    <header>已离线(1)</header><div class="row" data-session-id="99">历史<br>离线</div></aside>
    <main><div class="chat-header"><div class="title">同名诊所</div></div>
      <div class="msg-list"></div><textarea></textarea><button>发送</button>
    </main>
    <script>
      window.order=[1,2,3,4,5,6,7,8];
      window.sent=[];
      window.threads=Object.fromEntries(order.map(id=>[id,['客户问题'+id]]));
      function renderList(){
        const top=Math.floor(list.scrollTop/68);
        track.innerHTML=order.slice(top,top+3).map((id,i)=>
          '<div class="row" style="top:'+68*(top+i)+'px" data-session-id="'+id+'">同名诊所<br>'+threads[id].at(-1)+'</div>').join('');
      }
      let active;
      function openChat(id){
        active=Number(id);
        history.replaceState(null,'','/chat/?id='+id);
        document.querySelector('.msg-list').innerHTML=threads[id].map((text,i)=>
          '<div data-msg-id="m'+id+'-'+i+'" class="msg msg-'+(text.startsWith('客服')?'right':'left')+'"><div class="msg-bubble">'+text+'</div></div>').join('');
        document.querySelector('textarea').value='';
      }
      list.onscroll=renderList;
      track.onclick=e=>openChat(e.target.closest('.row').dataset.sessionId);
      document.querySelector('button').onclick=()=>{
        const text=document.querySelector('textarea').value;
        sent.push([active,text]);
        threads[active].push(text);
        openChat(active);
      };
      renderList();
      openChat(1);
    </script>`}));
  await page.goto('https://example.invalid/chat/?id=1');
  const cfg=loadConfig();
  Object.assign(cfg.console,{stateFile:'',metricsFile:'',alertWebhookUrl:''});
  cfg.session.debounceMs=0;
  const store=new InMemorySessionStore();
  const runtime=new RpaRuntimeController(cfg,store);
  runtime.setMode('dry_run');
  let release!:()=>void;
  const blocked=new Promise<void>(r=>{release=r});
  t.after(()=>release());
  const calls:string[]=[];
  const rpa=new QiyuWorkbenchRpa({config:cfg,store,runtime,orchestrator:{
    decide:async ({userText}: {userText:string})=>{
      calls.push(userText);
      if(userText==='客户问题1') await blocked;
      return {action:'reply',source:'clarify',hits:[],replyText:'客服回复'+userText};
    },recordExchange(){},
  }} as any);
  const api=rpa as any;
  api.resolveWorkbenchPage=()=>page;
  api.ensureOnlineStatus=async()=>{};
  const poll=async()=>{
    api.processingLock=true;
    try{await api.scanOnce(page)}finally{api.processingLock=false}
  };
  const rows=await readQiyuSidebar(page.mainFrame());
  assert.deepEqual(rows.rows.map(x=>x.sessionId).sort(),Array.from({length:8},(_,i)=>'session-'+(i+1)));
  assert.equal(await page.locator('#list').evaluate(el=>el.scrollTop),0);
  const fill = api.fillAndOptionallySend.bind(rpa);
  api.fillAndOptionallySend=(...args:any[])=>{
    if(args[2]==='session-7' && !args[5])throw Error('模拟第七个会话的输入框还未挂载');
    return fill(...args);
  };
  const detail=(id:number)=>runtime.getSessionDetail('session-'+id);
  const safety=setTimeout(release,25000);
  t.after(()=>clearTimeout(safety));
  for(let i=0;i<9&&!detail(8)?.pendingDraft;i++) await poll();
  assert.equal(detail(1)?.aiStage,'thinking');
  assert.equal(calls.filter(x=>x==='客户问题1').length,1);
  for(let i=2;i<=8;i++) assert.equal(detail(i)?.pendingDraft?.visitorText,'客户问题'+i);
  assert.equal(detail(99),undefined);
  await page.evaluate(()=>{
    const w=window as any;
    w.order=[2,3,8,6,5,4,1,7];
    w.threads[1].push('补充说明');
    w.renderList();
  });
  const draft=detail(7)!.pendingDraft!;
  assert.match(draft.sendError!,/草稿已保留/);
  const res=await rpa.sendPendingDraft('session-7','客服确认回复7',draft.createdAt);
  assert.equal(res.ok,true,res.error);
  assert.equal((await rpa.sendPendingDraft('session-7','客服确认回复7',draft.createdAt)).ok,false);
  await page.evaluate(()=>{
    const w=window as any;
    w.threads[7].push('发完马上追问');
    w.threads[3].push('后台补充');
    w.openChat(7);
    w.renderList();
  });
  release();
  for(let i=0;i<7;i++){
    await poll();
    if(detail(1)?.pendingDraft && detail(3)?.lastVisitorText?.includes('后台补充') && detail(7)?.pendingDraft)break;
  }
  assert.equal(detail(1)?.pendingDraft?.visitorText,'客户问题1\n补充说明');
  assert.equal(detail(3)?.pendingDraft?.visitorText,'客户问题3\n后台补充');
  assert.equal(detail(7)?.pendingDraft?.visitorText,'发完马上追问');
  assert.deepEqual(await page.evaluate(()=>(window as any).sent),[[7,'客服确认回复7']]);
});

test('双会话无滚动时，慢图片分析不阻塞后台文字；切换后主动接管不提交旧结果',async t=>{
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true});
  await page.route('**/*',route=>route.fulfill({contentType:'text/html;charset=utf-8',body:`
    <style>body{margin:50px 0 0 120px;width:280px}header{height:28px}.row{height:65px}main{position:absolute;left:500px;top:80px}</style>
    <aside><header>会话中(2)</header>
      <div class="row active">甲诊所<br>[图片]</div>
      <div class="row">乙诊所<br>怎么处理</div>
    </aside>
    <main><div class="chat-header"><div class="title"></div></div>
      <div class="msg-list"></div><textarea></textarea><button>发送</button>
    </main>
    <script>
      window.sent=[];
      function enter(i){
        history.replaceState(null,'','/chat/?id='+i);
        const rows=document.querySelectorAll('.row');
        rows.forEach((row,j)=>row.classList.toggle('active',i===j+1));
        document.querySelector('.title').textContent=i===1?'甲诊所':'乙诊所';
        document.querySelector('.msg-list').innerHTML='<div class="msg msg-left">'+
          (i===1?'<img width="120" height="100" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">':'怎么处理')+'</div>';
        document.querySelector('textarea').value='';
      }
      enter(1);
      document.querySelectorAll('.row').forEach((el,i)=>el.onclick=()=>enter(i+1));
      document.querySelector('button').onclick=()=>{
        const text=document.querySelector('textarea').value;
        sent.push([location.search,text]);
        document.querySelector('.msg-list').insertAdjacentHTML('beforeend','<div class="msg msg-right"><div class="msg-bubble">'+text+'</div></div>');
      };
    </script>`}));
  await page.goto('https://example.invalid/chat/?id=1');
  const cfg=loadConfig();
  Object.assign(cfg.console,{stateFile:'',metricsFile:'',alertWebhookUrl:''});
  cfg.session.debounceMs=0;
  cfg.vision.enabled=true;
  const store=new InMemorySessionStore(),runtime=new RpaRuntimeController(cfg,store);
  runtime.setMode('auto');
  let release!:()=>void;
  const vision = new Promise<void>(r=>{release=r});
  t.after(()=>release());
  const rpa=new QiyuWorkbenchRpa({config:cfg,store,runtime,orchestrator:{
    decide: async ({sessionId,images}: any)=>{
      if(sessionId==='session-1') {
        assert.equal(images.length,1);
        await vision;
      }
      return {action:'reply',source:'clarify',hits:[],replyText:'对应回复'+sessionId};
    },recordExchange(){},
  }} as any);
  const api=rpa as any;
  api.ensureOnlineStatus=async()=>{};
  api.resolveWorkbenchPage=()=>page;
  const watchdog=setTimeout(release,4000);
  t.after(()=>clearTimeout(watchdog));
  await api.scanOnce(page);
  assert.equal(runtime.getSessionDetail('session-2')?.lastVisitorText,'怎么处理');
  assert.equal(runtime.getSessionDetail('session-1')?.aiStage,'vision');
  assert.equal(runtime.getSessionDetail('session-1')?.messages[0]?.images?.length,1);
  runtime.setSessionTakeover('session-1',true,'人工接管');
  release();
  await page.evaluate(()=> (window as any).enter(1));
  await api.scanOnce(page);
  assert.equal(runtime.getSessionDetail('session-1')?.status,'human');
  assert.deepEqual(await page.evaluate(()=>(window as any).sent),[['?id=2','对应回复session-2']]);
});

test('模型请求有并发上限，撤销后丢弃旧结果，失败只重试一次',async()=>{
  const {SessionDecisions}=await import('../src/rpa/sessionDecisions.js');
  const jobs=new SessionDecisions(1);
  let release!:()=>void;
  const slow=new Promise<void>(r=>{release=r});
  const silent={action:'silent' as const,reason:'测试'};
  await jobs.prepare('a','turn1',async()=>{await slow;return silent});
  const waiting = await jobs.prepare('b','turn2',async()=>silent);
  assert.equal(waiting?.state,'queued');
  jobs.cancel('a');
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(jobs.get('a'),undefined);
  assert.equal(jobs.needsVisit('b'),true);
  let attempts=0;
  const fail=async()=>{attempts++;throw Error('模拟超时')};
  const first=await jobs.prepare('c','turn3',fail);
  assert.equal(first?.state,'failed');
  first!.failureShown=true;
  assert.equal(jobs.needsVisit('c'),false);
  first!.retryAt=Date.now()-1;
  assert.equal(jobs.needsVisit('c'),true);
  const second=await jobs.prepare('c','turn3',fail);
  assert.equal(second?.retryAt,undefined);
  await jobs.prepare('c','turn3',fail);
  assert.equal(attempts,2);
  assert.equal((await jobs.prepare('c','turn4',async()=>silent))?.state,'ready');
  jobs.clear();
  assert.equal(jobs.get('b'),undefined);
});

test('演练模式长列表滚到底部，跨屏同名无编号访客与历史人工同名，全部生成独立草稿', async t => {
  const browser = await chromium.launch({headless:true, ...(process.platform === 'win32' ? {channel:'chrome'} : {})})
    .catch(error => {
      if (!/Executable doesn't exist|not found at/.test(String(error))) throw error;
    });
  if (!browser) return t.skip('未安装本地浏览器');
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
      <header>会话中(16)</header>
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
      const count = 16;
      const box = document.getElementById('active-rows');
      box.innerHTML = Array.from({ length: count }, (_, idx) => {
        const id = idx + 1;
        const anonymous = id === 2 || id === count;
        const name = anonymous ? '微信用户' : '诊所客户' + id;
        // 两个同名访客不在同一屏，点击后 URL 才会暴露真实编号
        const attr = anonymous ? '' : ' data-session-id="' + id + '"';
        return '<div class="row" data-real-id="' + id + '"' + attr + '>' + name + '<br>咨询问题' + id + ' 15:' + String(10 + idx).padStart(2, '0') + '<span class="dot">1</span></div>';
      }).join('');
      function openChat(id) {
        const name = id === 2 || id === count ? '微信用户' : '诊所客户' + id;
        history.replaceState(null, '', '/chat/?id=' + id);
        document.querySelectorAll('#active-rows .row').forEach((r) => r.classList.toggle('active', Number(r.dataset.realId) === id));
        document.querySelector('.title').textContent = name;
        document.querySelector('.msg-list').innerHTML =
          '<div class="msg msg-left" data-msg-id="m-' + id + '"><div class="msg-bubble">咨询问题' + id + '</div></div>';
        document.querySelector('textarea').value = '';
      }
      box.onclick = (e) => {
        const row = e.target.closest('.row');
        if (row) openChat(Number(row.dataset.realId));
      };
      openChat(1);
      // 模拟坐席已把左侧列表滚到最底部（「会话中(16)」标题完全滚出视口上方，底部露出「已离线(2)」）
      const sb = document.getElementById('unified-sidebar');
      sb.scrollTop = sb.scrollHeight;
    </script>`}));
  await page.goto('https://example.invalid/chat/?id=1');

  // 1. 验证即使侧栏滚在最底部（会话中标题 top < 0），readQiyuSidebar 仍能完整找回全部 16 条会话且不误收已离线会话
  const scanned = await readQiyuSidebar(page.mainFrame());
  assert.equal(scanned.activeHeaderCount, 16);
  assert.equal(scanned.rows.length, 16);
  const anonymous = scanned.rows.filter(row => row.title === '微信用户');
  assert.equal(anonymous.length, 2);
  assert.notEqual(anonymous[0].key, anonymous[1].key);
  for (const row of anonymous) {
    assert.equal((await readQiyuSidebar(page.mainFrame(), row.key)).clicked, true);
    assert.equal(new URL(page.url()).searchParams.get('id'), row.snapshot.match(/咨询问题(\d+)/)?.[1]);
  }
  // 同名行预览完全相同（两人只发图）也应独立发现，点击后核对真实编号。
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('#active-rows .row:not([data-session-id])')) {
      el.innerHTML = '微信用户<br>[图片] 15:30';
    }
  });
  const imageRows = (await readQiyuSidebar(page.mainFrame())).rows.filter(row => !row.sessionId);
  assert.equal(imageRows.length, 2);
  const opened = new Set<string | null>();
  for (const row of imageRows) {
    assert.equal((await readQiyuSidebar(page.mainFrame(),row.key)).clicked,true);
    opened.add(new URL(page.url()).searchParams.get('id'));
  }
  assert.deepEqual(opened,new Set(['2','16']));
  await page.evaluate(() => (window as any).openChat(1));
  assert.equal(scanned.rows.some((r) => r.sessionId === 'session-901' || r.sessionId === 'session-902'), false);

  // 2. 验证 TurnDebounce 超过 60 秒不会被 hasPending 误删导致重新防抖死循环
  const { TurnDebounce } = await import('../src/rpa/visitorTurn.js');
  const deb = new TurnDebounce();
  assert.equal(deb.ready('s-busy', 'fp-a', 2500, 1_000), false);
  assert.equal(deb.hasPending(75_000), true, '超过 60 秒仍应保留到期防抖记录');
  assert.equal(deb.isDue('s-busy', 2500, 75_000), true);
  assert.equal(deb.ready('s-busy', 'fp-a', 2500, 75_000), true, '巡检一圈超过 60 秒回到该会话时应立即放行而非重开防抖');

  // 3. 验证演练模式下存在历史同名 human 会话（“微信用户”）+ 16 个并发异步会话时，全部 16 个会话都能生成草稿
  const cfg = loadConfig();
  Object.assign(cfg.console, {stateFile:'', metricsFile:'', alertWebhookUrl:''});
  cfg.session.debounceMs = 0;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  runtime.setMode('dry_run');
  // 注入一条历史同名“微信用户”人工接管旧会话，确保不会误阻塞新进线的无 ID “微信用户”会话(session-16)
  store.setHumanTakeover('session-old-wx', true);
  runtime.upsertSession('session-old-wx', { title: '微信用户', status: 'human' });

  const rpa = new QiyuWorkbenchRpa({
    config: cfg,
    store,
    runtime,
    orchestrator: {
      decide: async ({ userText }: { userText: string }) => {
        await new Promise((r) => setTimeout(r, 25));
        return { action: 'reply', source: 'kb_rag_llm', hits: [], replyText: '草稿:' + userText };
      },
      recordExchange() {},
    },
  } as any);
  const api = rpa as any;
  api.resolveWorkbenchPage = () => page;
  api.ensureOnlineStatus = async () => {};

  for (let round = 0; round < 40; round++) {
    await api.scanOnce(page);
    await new Promise((r) => setTimeout(r, 15));
    const readyCount = Array.from({ length: 16 }, (_, idx) => runtime.getSessionDetail('session-' + (idx + 1))?.pendingDraft).filter(Boolean).length;
    if (readyCount === 16) break;
  }

  for (let id = 1; id <= 16; id++) {
    const detail = runtime.getSessionDetail('session-' + id);
    assert.equal(detail?.pendingDraft?.text, '草稿:咨询问题' + id, `session-${id} 应在演练模式下成功生成草稿`);
  }
  assert.equal(runtime.getSessionDetail('session-901'), undefined);
});
