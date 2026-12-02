# v0.96.3 发布说明

- 正式发布拆成 `npm-release` 与 `code-review-release` 两个部署。GitHub Release 在 npm 实包校验通过后发布。
- 两个渠道共用同一份安装包；失败后按原运行恢复，不重打包或重复上传 npm。
- 审核功能和安装方式不变，不会自动升级或重启 DSH。

安装或升级见 [快速开始](README.md#快速开始第一次怎么用)。
