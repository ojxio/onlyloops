// @ts-check
const en = {
  started: "OnlyLoops upgrade requested",
  activated: "OnlyLoops upgrade complete",
  failed: "OnlyLoops upgrade failed",
  rolled_back: "OnlyLoops upgrade failed, previous release restored",
  rollback_failed: "OnlyLoops upgrade and recovery failed",
  unknown: "OnlyLoops upgrade outcome unknown",
  running: "Running at completion",
  hot: "Hot reload",
  cold: "Cold restart",
};

/** @satisfies {typeof en} */
const zh = {
  started: "OnlyLoops 已提交升级请求",
  activated: "OnlyLoops 升级完成",
  failed: "OnlyLoops 升级失败",
  rolled_back: "OnlyLoops 升级失败，已回滚并恢复服务",
  rollback_failed: "OnlyLoops 升级失败，回滚未能恢复服务",
  unknown: "OnlyLoops 升级结果未能确认",
  running: "操作结束时运行版本",
  hot: "热升级",
  cold: "冷重启",
};

export function upgradeLabels(locale = process.env.ONLYLOOPS_LOCALE || process.env.LC_ALL ||
    process.env.LC_MESSAGES || process.env.LANG || "en") {
  return /^zh(?:[-_.]|$)/i.test(locale) ? zh : en;
}
