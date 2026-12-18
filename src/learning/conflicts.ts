import {printerFault,confirmedStockQuestion} from '../domain/workflows.js';
export function conflicts(issue:string,steps:string){
 const reasons:string[]=[];
 if(confirmedStockQuestion(issue)&&/盘点/.test(steps)&&!/不(?:要|用|建议|是|应).{0,6}盘点|无需盘点/.test(steps))
  reasons.push('新到货应通过采购入库，核对是否误用盘点增加库存。');
 if(printerFault(issue)&&!/(厂家|厂商|售后)/.test(steps))
  reasons.push('打印机明确损坏时应联系厂家售后。');
 if(/已接诊|接诊完成|完成接诊/.test(issue)&&/删除/.test(issue)&&/(可直接|可以|点击|选择)删除(?:病历|接诊记录)/.test(steps))
  reasons.push('核对是否把删除处方内容误写成删除已接诊记录。');
 return reasons;
}
