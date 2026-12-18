// 首次隔离评测的固定统计。只展示汇总值，不能用来授权线上口语发布。
export const benchmark={
  "createdAt": "2026-12-18T15:09:25.482Z",
  "model": "deepseek-v4.1-flash",
  "recheck": {
    "createdAt":"2026-12-18T15:34:02.607Z",
    "history":{"passed":50,"total":50,"calls":65,"modelTurns":38,"tokens":45456,"p95":2529},
    "screenshotAsksBefore":7,"screenshotAsksAfter":2,
    "followups":{"passed":18,"total":18,"calls":8,"modelTurns":8,"tokens":3450,"p95":1436}
  },
  "smoke": {
    "total": 32,
    "passed": 32,
    "calls": 8,
    "tokens": 4763,
    "metered": 8,
    "modelTurns": 7,
    "serviceErrors": 0,
    "p95": 1269,
    "held": 0,
    "heldPass": 0,
    "modelPass": 7,
    "modelChecked": 7
  },
  "history": {
    "total": 50,
    "passed": 41,
    "calls": 82,
    "tokens": 60384,
    "metered": 82,
    "modelTurns": 46,
    "serviceErrors": 0,
    "p95": 2842,
    "held": 20,
    "heldPass": 11,
    "modelPass": 37,
    "modelChecked": 46
  },
  "byDomain": [
    {
      "domain": "库存管理",
      "passed": 9,
      "total": 10
    },
    {
      "domain": "收费退费",
      "passed": 7,
      "total": 10
    },
    {
      "domain": "问诊处方",
      "passed": 7,
      "total": 10
    },
    {
      "domain": "医保追溯码",
      "passed": 10,
      "total": 10
    },
    {
      "domain": "打印设备",
      "passed": 8,
      "total": 10
    }
  ],
  "a": {
    "total": 11,
    "passed": 8,
    "calls": 10,
    "tokens": 6748,
    "metered": 10,
    "modelTurns": 7,
    "serviceErrors": 0,
    "p95": 2658,
    "held": 0,
    "heldPass": 0,
    "modelPass": 4,
    "modelChecked": 7
  },
  "b": {
    "total": 11,
    "passed": 11,
    "calls": 7,
    "tokens": 3204,
    "metered": 7,
    "modelTurns": 7,
    "serviceErrors": 0,
    "p95": 858,
    "held": 0,
    "heldPass": 0,
    "modelPass": 7,
    "modelChecked": 7
  },
  "improved": 3,
  "regressed": 0
};
