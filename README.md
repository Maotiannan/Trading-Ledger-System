# MuLedger 收汇管理系统

在同一套账里追踪客户、发票、收据、付款明细和 SWIFT 水单。**Orders** 记录 PI 与业务进度；要查应收、付款和余额，请看 **Invoice Management** 或 **Dashboard**。

手机上点 INV NO 展开订单，点 ORDER 查看付款历史。账单导入、刷新匹配在页顶「…」，日期缺失条件在「筛选」。每张账单和每条明细的右下角「…」只操作对应记录。订单列表可直接勾选 PI，点「…」查看客户、备注及可用操作；收据顶部为「创建 / 生成 / 上传」，点收据「…」查看 MARK、付款人、图片或继续签名。

一级、二级管理员在管理范围内可删除普通账单或单个订单。手机从相应的「…」进入，桌面用垃圾桶。删除最后一行也会删除账单，确认前请核对编号和范围。保护条件见[账单操作说明](docs/page-action-contract.md#开票与同步)。

源码版本见 [package.json 的 version](package.json)。要确认自己正在使用的版本，打开本站 **Settings → Current Version（设置 → 当前版本）**；[本机默认设置页](https://localhost/settings)。发布分支或 Git 版本不能证明站点已经更新。

客户公司附件误删后请在保留期内联系管理员使用恢复区。发票交付重试、物流日期核验与内部财务读取边界见[数据与接口说明](docs/data-and-integrations.md)。

MuCont 与 MuLedger 分别登录和退出，可同时使用不同账号。登录使用 Ledger 登记邮箱及密码；用户在任一站修改自己的密码后，两站该账号均须重新登录。详见 [员工接口约定](tests/fixtures/staff-v1.md)。

获准使用 MuCont 的员工可自助委托个人 API Key，最长 365 天，无需每周登录续期。Ledger 只接受实时核权及授权范围内的客户查询，不接受委托登录、改密或财务操作。普通退出不影响委托，改密、停用、撤权或撤销后旧授权失效。

## 按任务查找

| 我想做什么 | 从这里开始 |
| --- | --- |
| 开票、核对来源金额、查定金抵扣和多付余额 | [账单、预付款与刷新操作](docs/page-action-contract.md#开票与同步) |
| 开签名收据、断网后找回原票、确认是否已入账 | [签名收据](docs/page-action-contract.md#签名收据) |
| 核对普通收据去向、状态筛选或重置下级密码 | [日常录入与筛选](docs/page-action-contract.md#日常录入与筛选) |
| 处理修改冲突，或了解付款明细、水单及客户资料能否修改 | [审批与其他页面](docs/page-action-contract.md#审批冲突) |
| 对照原票、订单有效抵扣、内部转移与导出 | [付款历史与报表](docs/page-action-contract.md#付款历史与报表) |
| 查客户欠款、在途日期、下载最新提单 | [日期与提单](docs/page-action-contract.md#日期与提单) |
| 查两套系统的客户编码、唛头和 PI 同步 | [客户身份读取](docs/integrations/mucont-customers-v1.md) · [数据与接口](docs/data-and-integrations.md) |
| 管理通知、审核发送、检查投递 | [邮件](docs/email-notification-operations.md) · [WhatsApp](docs/whatsapp-notification-operations.md) |
| 开发、隔离测试、查看待办 | [工程入口](AGENTS.md) · [变更清单](CHANGE_CHECKLIST.md) · [API 测试](docs/API_TESTING.md) · [维护清单](docs/maintenance.md) |
| 发布、回退或验证备份能否恢复 | [固定镜像发布](docs/pinned-site-release.md) · [备份与隔离恢复](docs/backup/muledger-local-backup.md) |

## 日常收款顺序

1. 在 **Customer Management** 核对客户、ORDER NAME 和联系方式；公司附件可在「编辑客户 → 公司文件」直接上传，不做 AI 识别。
2. 在 **Invoice Management** 核对应收；在 **Receipt Management** 上传、直接创建或生成签名收据。
3. 在 **Payment Detail Management** 归集收据，在 **SWIFT Management** 关联水单并跟进签收。自动关联仅使用当前账号可见的精确单号或登记别名。对不上时先查收据对应的客户、ORDER NO 和 INV NO，不要为了让余额一致再开一张收据。
4. 在 **Dashboard** 查看欠款或查询客户订单与付款历史。各页按账号权限展示；客户联系方式维护权限不等于发送通知权限。

收据列表、客户历史及订单付款记录可按需打开[轻量图片预览](docs/performance.md#收据图片预览)，仍可单独查看原图。

在 **Settings → Dashboard 设置** 可开启「银行转账中 SWIFT」，默认关闭；[查看统计口径](docs/page-action-contract.md#仪表盘银行转账中-swift)。
