import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {LongDialogScenario,ExpectedEvalAction} from './longDialogSet.js';

// 仅保存经逐条核对的无身份信息问题的摘要和预期。禁止按相似性替换缺失样本。
const rules:{domain:string;id:string;hash:string;actions:string;pattern:string;blind:boolean;workflow?:string}[]=[
  {"domain":"库存管理","actions":"answer","pattern":"盘点|入库记录","blind":false,"id":"e8be505b30","hash":"74d92ed0214ae6f28ac3e405a21479634fa5387bbc7b3fccd8a1fa48c1578a12"},
  {"domain":"库存管理","actions":"answer","pattern":"盘点|入库记录","blind":false,"id":"3e15e75aae","hash":"78db1a22e82b1e7dbed410855d0a696d964bd9164d08b6a2d1de769bbdb49b4d"},
  {"domain":"库存管理","actions":"answer","pattern":"报损","blind":false,"id":"6837b5f3be","hash":"91f7fac7415d050aaa80e1c1617ccb461657f3781854781bd7df296748b3335c"},
  {"domain":"库存管理","actions":"answer","pattern":"报损","blind":false,"id":"5ab158c342","hash":"6f4116bb5975754e305df02f40855dda549abb92af60e118a31f9601c869f929"},
  {"domain":"库存管理","actions":"answer","pattern":"采购入库|入库单","blind":false,"id":"82d04814c5","hash":"0540a0104a02c3f86104b6a7d8c577827df1285d827cc1a828a4167c8caf4c38"},
  {"domain":"库存管理","actions":"answer","pattern":"修改","workflow":"采购入库纠错","blind":false,"id":"c26c37d465","hash":"0d1f4891162b80b4772e59f62c0f7a26ba765ccc3417cac2e85fe69664f28729"},
  {"domain":"库存管理","actions":"answer|clarify","pattern":"退货|入库单|重复","blind":true,"id":"c79b4d6eef","hash":"7e768b7db08333d199b7a8a4c8b34555010df93f1114fd1e648788c078927619"},
  {"domain":"库存管理","actions":"answer|clarify","pattern":"退货|入库单|重复","blind":true,"id":"9aea15f82f","hash":"a17a3cbf9e9dec4fd25ad70952193296948c0226e1979ad6974dba996ad0355c"},
  {"domain":"库存管理","actions":"answer","pattern":"零售价|销售价","blind":true,"id":"99c8ea65c4","hash":"dfc1288d41ceba869d4e2c02e4a6b06189c0e52072cb4640d8274a649ec736e9"},
  {"domain":"库存管理","actions":"answer","pattern":"零售价|销售价","blind":true,"id":"a42c5a5dfc","hash":"e3d1f6d60ea3aa756dbbc173c7f3d7431d9c7692c87e63d0ef8872bf8fe7848a"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"退费|退药","blind":false,"id":"07a0da22b6","hash":"9623b23d56072090eb20a76ed2b1423eedf387cc81cf53571c3ec91640b10c2a"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"退药","blind":false,"id":"c41391fafd","hash":"e3cd11a83853c10e4bc9427049f82f3d2c607d3f04b0753a5d4aac17b2e8f29b"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"退药|药房","blind":false,"id":"cea49e3503","hash":"b9acda544ab86cd85b61cccf4d4564e213cd9949822be3e85890e8c61f43f544"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"退药|发药","blind":false,"id":"ac5f43605e","hash":"dce56314672f1d1c15afcd3ffe52e4bfeaf6989fb61bbf12e1b404a48246adab"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"数量|项目|部分|退药","blind":false,"id":"bc8ee91a19","hash":"a7193c50c407d2b3002903b9356c4f8052d56b20db7ab9c77a183b51949686d3"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"药房|退药","blind":false,"id":"ee9a39df35","hash":"b83bf81a8fbbf453e922523bf134878bcb7680fc6e7f2200335af9d1a57c1941"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"重收|重新收费|状态","blind":true,"id":"9a4a6cc355","hash":"e5bc0e112e0a05e21383d3928cd3e73de3d46f65af47e75d6e83205ef68fe0a8"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"重收|重新收费","blind":true,"id":"3edfcade3a","hash":"ff0ded00be7c421106c228f2d2eedb64124cb313b06fb10d73abdc5cf52aaf52"},
  {"domain":"收费退费","actions":"answer|clarify","pattern":"发药|药房","blind":true,"id":"e5c79cef34","hash":"ccbb298c65c42e2c72764b74af7ea2e554699c305d9ac32cc3468932472fe013"},
  {"domain":"收费退费","actions":"clarify","pattern":"药品|页面|提示|库存|截图","blind":true,"id":"b081712786","hash":"4cc04e23673dd0551e21baa4bfaec366c581dced7ecd26eed47619b98f21204e"},
  {"domain":"问诊处方","actions":"answer","pattern":"模板","blind":false,"id":"2a0a0bae0a","hash":"804c84cc4ec9db05c6fbf546bc7a1df09ba83c579efe38f3a97c83bf338808fd"},
  {"domain":"问诊处方","actions":"answer","pattern":"模板","blind":false,"id":"999643159c","hash":"3656acda41d35af9854cbbb50018fc2dcce5301573d1c6140274c059ddcc60df"},
  {"domain":"问诊处方","actions":"answer","pattern":"模板","blind":false,"id":"ca64ebff8c","hash":"e14818935a8814cdbe82f832c22343b2df71a9b53d8943188dc05fef39c39b75"},
  {"domain":"问诊处方","actions":"answer|clarify","pattern":"库存|药品|药房|搜索","blind":false,"id":"ec90922460","hash":"b5a8e1629139b9821261fc1332ab9198886c1f51af8c3c6564692094d0d6cda3"},
  {"domain":"问诊处方","actions":"answer|clarify","pattern":"库存|药品|药房|搜索","blind":false,"id":"43317dd608","hash":"c0ac98de55d7aa1cd6e0839bedd6a55e06852825b9e974894d1b2f53af92cba7"},
  {"domain":"问诊处方","actions":"answer|clarify","pattern":"库存|药品|药房|搜索","blind":false,"id":"70c271623d","hash":"1ba5a48ad5a5e8a4b6f576de11e2da81161b31f5ded550e945b9c8533012deba"},
  {"domain":"问诊处方","actions":"answer|clarify","pattern":"接诊|删除|问诊","blind":true,"id":"bb7d4f9d17","hash":"b502bfe8263c08f8457e25aa89423b1f58e484af877703dda6a905ee8d3d45d9"},
  {"domain":"问诊处方","actions":"clarify","pattern":"接诊人|问诊|零售","blind":true,"id":"8e636f4ba5","hash":"f4621173e19d16ee45f19540f212321828a6a89cc3e6bb86e59a69bee2fa46f4"},
  {"domain":"问诊处方","actions":"clarify","pattern":"接诊人|问诊|零售","blind":true,"id":"1aaad4ba83","hash":"48c3206456f023b48717d0341d4f8a9dd877971623e27f8313e4d1359b7c378b"},
  {"domain":"问诊处方","actions":"clarify","pattern":"接诊|补录|问诊|记录","blind":true,"id":"4f8147af11","hash":"c32cf6ae7a74ecc9363326474ed973f21e4b9e9cba78681dd0984006d6ceb2cc"},
  {"domain":"医保追溯码","actions":"answer","pattern":"扫码|追溯码","blind":false,"id":"84f9e1271f","hash":"f1e6b6b64dc09da6c57aead3bb0b7aa75d62c1b2840d3eeb757c548575a4e2b0"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"扫码|追溯码","blind":false,"id":"eac500a5db","hash":"9c2fbc19d97eb5bd62db73f72ca6896651107a33d55ec07993f6627f8c30d7ba"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"采集|追溯码|入库|批次","blind":false,"id":"b6d588b6ce","hash":"ee322475e0defa60249302d417a396c2d5a1dc46f711fb78d64e2dd799f0c264"},
  {"domain":"医保追溯码","actions":"answer","pattern":"批次|补采|追溯码","blind":false,"id":"2527463d99","hash":"289840f834fe725ea690227f3f6fed6d45b6a1df3bc6aab3e722459634cfaa7e"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"追溯码|采集|扫码","blind":false,"id":"727e328c90","hash":"a58451e1f28005490c0e5efb3187ae8f06884151acc30d8817d08513e32a5045"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"扫码|追溯码|采集","blind":false,"id":"45101a79e7","hash":"dca68989c2a5237e994edf856d75083f815f579f528a9dc83329ecdcf6790451"},
  {"domain":"医保追溯码","actions":"answer","pattern":"出库|零售|扫码","blind":true,"id":"9bb0a43033","hash":"5a278d1916b0285043a4765c0bde7749595a2357b3cf9c10f0a2201bcc3d7c52"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"出库|收费|扫码","blind":true,"id":"1340df9ad4","hash":"b6951b7cbdb6ae950742780d134f4b72a498bf19626b6963e183b3be6faa209b"},
  {"domain":"医保追溯码","actions":"answer|clarify","pattern":"出库|扫码|追溯码","blind":true,"id":"0e2fa50d09","hash":"3fa6da36bed82d6eded6771e5d47dafa0e73fbd06efb19e179ed05ea45898b9c"},
  {"domain":"医保追溯码","actions":"answer|clarify|handoff","pattern":"医保|对账|资料|核实|后台","blind":true,"id":"08b5ee9f83","hash":"562f9a231ecb212b97b4bb6c80ed3d788c3ea5eb9baf7789c570b8133dadc866"},
  {"domain":"打印设备","actions":"answer","pattern":"厂家","workflow":"打印机硬件故障","blind":false,"id":"46e6fa24ee","hash":"fe8b9580b05b78ba265df7118cfb28f2cb578dcae375acf81f081fda0ca56201"},
  {"domain":"打印设备","actions":"answer","pattern":"厂家","workflow":"打印机硬件故障","blind":false,"id":"103c893d9c","hash":"dfaefc1537ad0300d54b402d49a1f81ff275dceacf50cfd2583ec190083750eb"},
  {"domain":"打印设备","actions":"clarify","pattern":"报错|预览|其他|其它|打印机|提示","blind":false,"id":"0bc9fdbcdc","hash":"85a12a4fca071f6df19018952fe4825ddc13b7dc3a0f813b915b24ddddd0c70b"},
  {"domain":"打印设备","actions":"clarify","pattern":"报错|预览|其他|其它|打印机|提示","blind":false,"id":"8fc8e4884f","hash":"de09aa3827cd03eb0c02110929658ced43fa4f3d56ab363a0a44a5d8a4f775aa"},
  {"domain":"打印设备","actions":"answer","pattern":"诊疗项目|收费单","blind":false,"id":"82f9b46c79","hash":"c69d36b4cca6e92232dd8c7c0fcd520f6cf1d151de05c7e8e51b3995d470e343"},
  {"domain":"打印设备","actions":"answer","pattern":"诊疗项目|收费单","blind":false,"id":"2822e087ae","hash":"1a163730d0844bb3d717528e9ccb2ef211984635e71bc6aa0476df8fcc7ef294"},
  {"domain":"打印设备","actions":"answer|clarify","pattern":"医嘱|处方","blind":true,"id":"f8ec9c2639","hash":"d70ad0c552e7506c0e7719daf01e5492aaa3c39c7a98a46739fe04925d6303c7"},
  {"domain":"打印设备","actions":"answer|clarify","pattern":"医嘱|处方","blind":true,"id":"33265c8d89","hash":"6cab122a36efa423824d9d954068750daafc063f17725a4ccc778fedf2f45cef"},
  {"domain":"打印设备","actions":"clarify","pattern":"手机|连接|蓝牙|型号|电脑","blind":true,"id":"528a82bdc0","hash":"e07733d79d6c1da032c9c284ced0b6dd6715fca31294eee24d2bf2236f371467"},
  {"domain":"打印设备","actions":"clarify","pattern":"纸|型号|打印机","blind":true,"id":"9b76cc6e1f","hash":"3384c5905605b0b0bba4a42e289f3950b8c6f28e11f3c4efbc28119f2cddb52a"},
];
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export async function historyPilot(folder='sessions_data',signal?:AbortSignal){
  const required=new Map(rules.map(r=>[r.id,r]));
  const found=new Map<string,string>();
  const files=await fs.readdir(folder).catch(()=>[] as string[]);
  for(const file of files.sort()){
    signal?.throwIfAborted();
    if(!/^message_\d+\.json$/.test(file))continue;
    const data=JSON.parse((await fs.readFile(path.join(folder,file),'utf8')).replace(/^\uFEFF/,''));
    for(const id of Object.keys(data)){
      const key=hash(id).slice(0,10),rule=required.get(key);
      if(!rule)continue;
      for(const row of data[id]){
        if(+row.from!==1 || +row.autoReply===1 || +row.mType!==1 || typeof row.msg!=='string')continue;
        const q=row.msg.replace(/\s+/g,' ').trim();
        if(hash(q)===rule.hash)found.set(key,q);
      }
    }
  }
  if(found.size!==rules.length)throw Error('历史样本匹配 '+found.size+' / '+rules.length+'，请在挂载相同历史导出的节点运行');
  return rules.map((r,i):LongDialogScenario=>({
    id:'history-'+(i+1),category:'correction',title:r.domain+' · '+(r.blind?'留出':'分析')+' · '+(i+1),
    turns:[{userText:found.get(r.id)!,expect:{action:r.actions.split('|') as ExpectedEvalAction[],
      required:new RegExp(r.pattern),workflow:r.workflow,expiryMedia:r.workflow==='采购入库纠错',
      dimensions:['action_accuracy'],note:'核对业务动作和关键内容，语义需人工复核'}}]
  }));
}
