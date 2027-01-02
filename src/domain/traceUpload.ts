// R78 和 R79 共用同一组提示。不能从“已销售”等普通业务状态推断平台报错。
const prompts = {
  inactive: /追溯码未激活/,
  cancelled: /追溯码已注销/,
  format: /追溯码格式错误|未通过码制校验/,
  repeated: /同一(?:张)?单据内追溯码重复/,
  sold: /追溯码已销售/,
  package: /同时上传上下级包装码/,
  flow: /流向重复|重复流向/,
  bill: /单据(?:编号或内容|编号|内容)重复/,
} as const;

export function traceUploadIssue(input:string) {
  const text=input.replace(/\s/g,'');
  if (/医保|支付|扣款|入驻|审核|退费|漏扫|漏采|未扫|未采集/.test(text)) return;
  if (text.includes('未能获取平台最终处理结果')) return 'pending';
  const platform=/[码马]上放心|追溯码.{0,8}(?:上传|上报)|(?:上传|上报).{0,8}追溯码/.test(text);
  if (!platform && !/同时上传上下级包装码|同一张?单据内追溯码重复|未通过码制校验/.test(text)) return;
  if (/暂未获取最终处理结果|限流|平台(?:系统|服务)?(?:暂时)?异常|平台服务暂时繁忙/.test(text)) return 'pending';
  if (/已销售后|已销售的|已销售了|怎么查已销售|上传成功/.test(text)) return;
  const keys=(Object.keys(prompts) as (keyof typeof prompts)[]).filter(k=>prompts[k].test(text));
  if(keys.length===1) return keys[0];
}
