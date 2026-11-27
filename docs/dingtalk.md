# 钉钉应用配置与权限

先决定启用哪些功能。一对一私聊只需要企业内部机器人和应用身份。免 @ 读取普通群消息、获取群文件和归档后解散群，分别使用群主授权的个人渠道。应用的 Client Secret 与群主的登录凭据由不同身份持有。

## 企业内部应用和机器人

在钉钉开放平台选择自己的组织，在应用开发中创建企业内部应用。添加机器人能力，填写名称、简介，消息接收模式选择 **Stream**。到应用的权限管理按下表申请，创建并发布版本，设置可使用该应用的人员。在钉钉客户端用可见范围内的账号打开机器人。手动接入已有群时，先在群设置中加入该机器人。

| 需要的功能 | 用哪种身份 | 控制台权限或需要核对的接口 |
| --- | --- | --- |
| 私聊文字、群内 @ 后回复、读取发给机器人的附件 | 应用机器人 | **企业内机器人发消息权限** `qyapi_robot_sendmsg`。机器人接收使用 Stream。核对 `robot/oToMessages/batchSend`、`robot/groupMessages/send`、`robot/messageFiles/download` 对应用可用 |
| 把本轮生成的文件回传到钉钉 | 应用机器人 | 还需能调用上传媒体文件 `/media/upload`，然后调用相应的单聊或群聊发送接口。回传文件使用 `sampleFile`，普通图片使用图片消息 |
| 进度卡、设置、审批、表单和快捷操作 | 应用机器人 | **卡片实例写权限** `Card.Instance.Write`。需能创建并投放及更新卡片实例，模板对应用可见，交互回调类型为 Stream |
| 随项目新会话自动建群、改群名 | 企业应用 | **群会话管理** `qyapi_chat_manage`。普通内部群使用 `/chat/create`、`/chat/update`，建群后还要允许 `dingtalk.corp.chatbot.addchatbotinstance` 把当前机器人加进群。设置场景群模板时使用 `scenegroup/create` 和 `scenegroup/update` |
| 自动群里直接发文字、合并记录 | 群主 DWS 个人渠道 | 允许指定成员通过 CLI 访问个人数据，授权「获取当前用户信息」和**拉取会话消息内容** `chat.message:list`。用于核对本人、按群拉取消息及读转发子消息 |
| 自动群里直接发图片、文件和语音 | 群主 DWS 个人渠道 | 在上一行基础上增加**获取文件下载链接** `drive:download`，允许获取消息里引用的资源。语音本地转写另需解码器和模型 |
| 归档两分钟后解散自动群 | 群主 DWS 个人渠道 | 群主身份核验和 **创建群聊** `chat.group:create`。钉钉将 `dismiss_group` 归入这个权限。仅使用自动建群时无需开此个人权限 |

权限界面可能同时展示很多关联接口。按上表的权限点或具体接口搜索并核对应用版本、组织与成员范围。「单聊机器人使用管理权限」主要用于管理单聊快捷入口；本项目的操作菜单通过消息卡片实现。[钉钉应用权限管理](https://open.dingtalk.com/document/development/manage-permissions-enterprise) · [机器人发送群消息](https://open.dingtalk.com/document/group/the-robot-sends-a-group-message) · [官方 Stream SDK](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs)

## 卡片配置

传声筒默认使用两套公共模板，分别展示状态和收集表单。如果应用所在组织限制公共模板，到钉钉卡片平台导入下面链接中对应的模板 JSON，保留变量名和表单回调结构，发布并允许该应用调用。在私有 `relay.env` 增加下列变量，填入自己发布的模板 ID 后重启。后台在同一张进度卡上调用更新接口，表单使用 Stream 回调提交选择。验收时既要看到卡片，也要点击后看到新状态。

| 模板 | 私有配置变量 | 兼容的模板 |
| --- | --- | --- |
| 状态和进度 | `DINGTALK_DISPLAY_TEMPLATE_ID` | [展示卡 JSON](https://github.com/soimy/openclaw-channel-dingtalk/blob/8a73a59fd8513a89e5f2219adaec61c7c4ceab9a/docs/assets/card-template-v2.json) |
| 操作、选择和审批 | `DINGTALK_FORM_TEMPLATE_ID` | [交互表单 JSON](https://github.com/soimy/openclaw-channel-dingtalk/blob/8a73a59fd8513a89e5f2219adaec61c7c4ceab9a/docs/assets/dingtalk-ask-user-card-template.json) |

展示卡的页脚使用 `statusLine`。要在交互表单中显示同样的页脚，在表单模板的最后一个按钮下方添加基础文本，绑定新增的字符串变量 `sessionFooter`，文字样式选择脚注。发布企业模板后，将模板 ID 填入 `DINGTALK_FORM_TEMPLATE_ID`。

## 群主渠道和免 @ 输入

1. 在选择的钉钉组织中为应用配置专用 CLI 渠道，仅将实际群主加入可用成员。如果组织启用了「通过 CLI 访问个人数据」准入，先由管理员批准。使用自建应用本机登录时，在应用安全设置登记所用的 OAuth 回调，已验证的本机组合是 `http://127.0.0.1` 和 `https://login.dingtalk.com`。身份授权 `openid` 和 `corpid` 用于确认账号和组织，业务权限仍按上表分别启用。
2. 安装官方 DWS CLI。传声筒按 `$RELAY_STATE_DIR/bin/dws` 调用它，默认位置为 `~/.codex-im-relay/bin/dws`。保留官方发行包附带的运行库和资源，先在服务所用系统账号下验证该路径能执行。已验证版本为 v1.0.69。[DWS 官方发行包](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases) · [官方登录和安装说明](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md)
3. 在该账号本地终端通过专用应用登录。可执行 `dws auth login --help` 查看自有应用的 Client ID、Client Secret 和授权选项，使用本地私有凭据完成 `auth login`。选择与建群应用相同的企业。通过 `dws profile list` 和 `dws auth status --profile '<企业ID>:<员工ID>'` 核对登录身份、有效期及对应账号。凭据只保存在运行服务的机器上。
4. 在 `config.json` 的 `dingtalkGroups` 对象增加 `ownerProfile`，值是上一步的 `企业ID:员工ID`。其中员工 ID 必须等于 `owner`。增加 `ordinaryMessagesSince`，值填**实际启用时刻**的 ISO 8601 字符串，例如用 `node -p 'new Date().toISOString()'` 生成。重启后，轮询只在本应用自动创建并有建群回执的专用群生效，服务只转给 Codex 启用后群主本人发送的内容。同一条消息按消息 ID 去重。
5. 归档解散可独立启用。若确实需要，在同一对象设置 `"dismissArchivedGroups": true`。符合条件的自动群在桌面聊天持续归档满 120 秒后由群主解散；宽限期内取消归档会取消解散。解散会失去原钉钉群记录。手动配对和固定绑定的群不进入这项策略。

## 语音转写（可选）

当钉钉提供可用转写时优先使用。普通群语音需要在本机解码时，代码从状态目录寻找 Python 3.11 虚拟环境和多语言 Whisper 模型：

```sh
state="${RELAY_STATE_DIR:-$HOME/.codex-im-relay}"
python3.11 -m venv "$state/voice-env311"
"$state/voice-env311/bin/python" -m pip install pywhispercpp==1.5.1 imageio-ffmpeg==0.6.0 pilk==0.2.4
mkdir -p "$state/voice-models"
curl --fail --location --output "$state/voice-models/ggml-small-q5_1.bin" \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin
```

语音解码和 Whisper 推理在服务主机进行，转写结果进入绑定的 Codex 会话。发送一条含已知短句的真实语音来验证自己客户端的编码。[Whisper 模型文件](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-small-q5_1.bin)

## 新企业上线验收

| 测哪一步 | 用什么判断成功 |
| --- | --- |
| 机器人身份 | 发现命令收到本人在私聊发出的消息，启动服务后能连续问答两轮 |
| 机器人和群身份 | 新建一次测试会话，桌面正确项目下有同名聊天，钉钉仅出现一个群，私聊入口能跳到该群 |
| 权限和卡片回调 | 打开「会话设置」，选择一个可恢复的设置并保存，再打开卡片核对；发一个多步任务观察同一张进度卡更新 |
| 普通输入和附件 | 在专用群无需 @ 发送文字、图片、小文件，再合并转发两条文字和小附件。让 Codex 读出专门放入文件的校验词 |
| 文件回传 | 让 Codex 创建并链接一个新 CSV，在手机打开收到的文件核对其内容 |
| 归档解散 | 仅在自行启用时，用专门的一次性测试群先验证宽限期内取消归档，再验证持续归档满两分钟后原群解散 |
| 恢复与隔离 | 两个会话使用不同校验词。后台重启后分别核对，消息应回到各自的群；`doctor` 无耗尽的回传 |

遇到 `PAT_ORG_POLICY_DENIED` 或 `COMMAND_INACTIVE` 时，按返回的操作和权限点检查对应组织的 DWS 渠道。若机器人能回文字、普通群输入却无回应，优先核实个人渠道。登录、员工 ID、企业 ID、会话及附件标识应只在本机查看。报告问题时可提供功能名称、版本、已脱敏的错误码和复现步骤。
