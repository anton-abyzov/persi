import type { PhraseCatalog } from "../../phrases";

/** Simplified Chinese: who may open another machine's screen, and taking that back (2101). */
export const screenAccessZh: PhraseCatalog = {
  "Asking {machine}…": "正在询问 {machine}…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "已拒绝。正在等待 {machine} 删除其权限。",
  "Take back the access of {device}": "撤销 {device} 的访问权限",
  "Take back": "撤销",
  "Devices that may open this screen": "可以打开此屏幕的设备",
  "Take back the access of {device}?": "撤销 {device} 的访问权限？",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "这是你正在使用的设备。它将无法再打开 {machine} 的屏幕。只有在 {machine} 旁的人才能重新允许它。",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "它将无法再查看、控制或解锁 {machine}，已打开的查看也会结束。只有在 {machine} 旁的人才能重新允许它。",
  View: "查看",
  Control: "控制",
  Unlock: "解锁",
  "Login screen": "登录屏幕",
  "Persi on {machine} is too old to show this. Update it there first.":
    "{machine} 上的 Persi 版本过旧，无法显示此内容。请先在那里更新。",
  "{machine} did not accept this device.": "{machine} 未接受此设备。",
  "{machine} could not be reached, so nothing is shown.":
    "无法连接 {machine}，因此未显示任何内容。",
  "No device may open the screen of {machine} without asking.":
    "没有设备可以不经询问就打开 {machine} 的屏幕。",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "{machine} 上的 Persi 应用版本过旧，无法说明它允许哪些设备进入。以下是已批准的设备。撤销某台设备的访问权限后，它会立即被拒绝。",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "{machine} 上的 Persi 应用没有响应。以下是已批准的设备。撤销某台设备的访问权限后，它会立即被拒绝。",
  "Nothing was taken back": "未撤销任何权限",
  "Not confirmed": "未确认",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine} 没有响应，因此 {device} 可能仍有访问权限。请重试。",
  "Access taken back": "访问权限已撤销",
  "{device} has to be allowed again by a person at {machine}.":
    "需要由在 {machine} 旁的人重新允许 {device}。",
  "Not taken back for good": "未永久撤销",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine} 无法保存此更改，因此 {device} 之后可能会再次获得访问权限。请重试。",
  "Refused from now on": "从现在起拒绝访问",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} 无法打开 {machine} 的屏幕。那里的 Persi 更新后，其权限将被删除。",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} 无法打开 {machine} 的屏幕。那里的 Persi 响应后，其权限将被删除。",
  "Access taken back by {device}": "已通过 {device} 撤销访问权限",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "请使用Touch ID 或这台 Mac 的密码确认，以打开 {machine} 的屏幕。未打开任何内容。",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} 无法读取应拒绝哪些设备，因此任何人都无法查看其屏幕。需要有人在那台设备上关闭屏幕共享，然后重新开启。",
};
