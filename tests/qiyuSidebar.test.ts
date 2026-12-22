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
