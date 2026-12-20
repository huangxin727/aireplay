// 在离线空白页内渲染。只适用于逐张核对过的本批窗口布局，控件或数据位置变化时须重新标定。
// 调用 page.evaluate(renderGuide, {id, capture})，capture 是内存中的窗口截图。
export async function renderGuide({id, capture}) {
  const source = new Image();
  source.src = capture;
  await source.decode();
  if (source.naturalWidth !== 2560 || source.naturalHeight !== 1392) throw Error('请重新核对窗口布局和遮挡位置');
  const canvas = document.createElement('canvas');
  canvas.width = source.naturalWidth;
  canvas.height = source.naturalHeight;
  const ctx = canvas.getContext('2d', {alpha: false});
  ctx.drawImage(source, 0, 0);
  const red = '#cf3026';
  function box(x,y,w,h,color,r=6) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x,y,w,h,r);
    ctx.fill();
  }
  function text(value,x,y,size,color) {
    ctx.font = 'bold '+size+'px "Microsoft YaHei",sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(value,x,y);
  }
  // 直接覆盖像素，不使用模糊、透明图层或可撤销的前端遮罩。
  function hide(x,y,w,h) { box(x,y,w,h,'#dce3ed',4); }
  function stockRows(count,menu=false) {
    for(let i=0;i<count;i++) {
      const y=338+i*59;
      box(70,y,menu?281:174,38,'#c7ddf6');
      for(const [x,w] of [[714,340],[1112,185],[1395,90],[1576,86],[1750,130],[1924,200],[2160,260]]) {
        hide(x,y,menu&&x===2160&&i<3?139:w,38);
      }
    }
    box(40,1290,650,63,'white');
    box(1710,menu?1295:640,136,56,'white');
  }
  const detail=id==='stock-expiry';
  // 遮去采集工具浮条，保留原导航和窗口尺寸。
  box(1147,10,270,13,'#eff3fa',0);
  box(1158,23,248,23,detail?'white':'#4c6394',0);
  if(detail)box(1140,23,290,61,'white',0);
  else box(1179,31,219,22,'#4c6394',0);
  box(180,31,179,53,detail?'#293550':'#4c6394');
  if(!detail)box(2397,28,154,59,'#4c6394');
  switch(id) {
    case 'prescription-instructions':
      box(1795,348,690,866,'#f2f5f9');
      text('预览内容已隐藏',2140,784,28,'#667891');
      break;
    case 'billing-hold':
      box(1190,610,176,166,'white');
      for(const x of [89,151,216])box(x,171,12,35,'white',0);
      break;
    case 'stock-arrival':
      stockRows(16,true);
      break;
    case 'stock-lookup':
      stockRows(5);
      box(2170,1255,200,110,'white');
      break;
    case 'stock-expiry':
      for(let i=0;i<5;i++)box(66,333+59*i,188,46,'#77808c');
      box(35,1290,625,63,'#8c8c8c');
      hide(838,31,202,45);
      hide(799,104,143,47);
      box(725,321,1410,82,'#f1f3f6',0);
      for(const [x,w] of [[733,65],[824,410],[1280,109],[1410,109],[1543,115],[1682,112],[1831,128],[1999,131]]) hide(x,343,w,35);
      box(706,415,578,56,'white');
      hide(799,1330,116,42);
      break;
    default: throw Error('未核对的页面');
  }
  // 箭头以红框边界为终点，标签避开控件。坐标均相对于完整窗口。
  function point(n,label,[x,y,w,h],cx,cy) {
    const tw=label.length*32+93;
    const dx=x+w/2-cx,dy=y+h/2-cy;
    const distance=Math.hypot(dx,dy);
    const end=distance*(1-Math.min(w/2/Math.abs(dx),h/2/Math.abs(dy)))-7;
    ctx.save();
    ctx.translate(cx,cy);
    ctx.rotate(Math.atan2(dy,dx));
    for(const [color,size] of [['white',12],[red,7]]) {
      ctx.strokeStyle=color;
      ctx.lineWidth=size;
      ctx.beginPath();
      ctx.moveTo(0,0);
      ctx.lineTo(end-20,0);
      ctx.stroke();
      ctx.fillStyle=color;
      ctx.beginPath();
      ctx.moveTo(end,0);
      ctx.lineTo(end-27,-size-6);
      ctx.lineTo(end-27,size+6);
      ctx.fill();
    }
    ctx.restore();
    ctx.beginPath();
    ctx.roundRect(x,y,w,h,9);
    for(const [color,size] of [['white',9],[red,5]]) {
      ctx.strokeStyle=color;
      ctx.lineWidth=size;
      ctx.stroke();
    }
    const left=cx-tw/2;
    box(left-3,cy-35,tw+6,70,'white',16);
    box(left,cy-32,tw,64,red,14);
    box(left+10,cy-22,44,44,'white',22);
    text(String(n),left+32,cy+1,30,red);
    text(label,cx+23,cy+1,31,'white');
  }
  if(id==='prescription-instructions') {
    point(1,'管理',[1888,31,80,53],1928,191);
    point(2,'打印设置',[39,700,111,47],352,674);
    point(3,'处方',[262,101,74,62],548,212);
    point(4,'勾选医嘱',[448,859,104,47],802,882);
    point(5,'保存',[270,1280,105,61],579,1310);
  } else if(id==='billing-hold') {
    point(1,'收费',[704,31,79,53],745,213);
    point(2,'挂单',[104,164,63,47],133,407);
    point(3,'核对日期',[290,164,79,47],495,343);
    text('挂单与日期筛选 · 局部放大',1062,421,30,'#455677');
    box(550,462,1024,190,'#e0e6ee',15);
    ctx.drawImage(canvas,38,158,338,58,555,470,1014,174);
  } else if(detail) {
    point(1,'鼠标移到药品行',[816,324,442,72],1037,570);
    point(2,'核对有效日期',[1990,264,151,132],1848,570);
    point(3,'点击行末铅笔',[2453,328,65,65],2308,570);
    // 用界面自身的铅笔图标作放大提示。
    box(2240,657,136,136,'#e0e6ee',15);
    ctx.drawImage(canvas,2463,338,44,44,2244,661,128,128);
  } else {
    point(1,'库存',[1110,32,71,51],1000,131);
    point(2,'采购入库',[175,104,113,60],413,279);
    if(id==='stock-arrival') {
      point(3,'新增采购入库',[2297,190,218,59],2070,128);
      point(4,'手动入库',[2312,261,126,46],2084,394);
    } else {
      point(3,'按单号或药名查找',[813,190,792,60],1210,424);
      point(4,'搜索',[2016,191,95,58],2064,424);
      point(5,'点击原单单号',[65,332,185,49],516,453);
    }
  }
  return canvas.toDataURL('image/png');
}
