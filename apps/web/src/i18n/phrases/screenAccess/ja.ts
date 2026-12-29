import type { PhraseCatalog } from "../../phrases";

/** Japanese: who may open another machine's screen, and taking that back (2101). */
export const screenAccessJa: PhraseCatalog = {
  "Asking {machine}…": "{machine} に問い合わせています…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "拒否中です。{machine} が権限を削除するのを待っています。",
  "Take back the access of {device}": "{device} のアクセスを取り消す",
  "Take back": "取り消す",
  "Devices that may open this screen": "この画面を開けるデバイス",
  "Take back the access of {device}?": "{device} のアクセスを取り消しますか？",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "これは現在使用中のデバイスです。{machine} の画面を開けなくなります。再び許可できるのは、{machine} の前にいる人だけです。",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "{machine} の表示、操作、ロック解除ができなくなり、開いている表示も終了します。再び許可できるのは、{machine} の前にいる人だけです。",
  View: "表示",
  Control: "操作",
  Unlock: "ロック解除",
  "Login screen": "ログイン画面",
  "Persi on {machine} is too old to show this. Update it there first.":
    "{machine} の Persi は古すぎるため、これを表示できません。先にそちらでアップデートしてください。",
  "{machine} did not accept this device.": "{machine} はこのデバイスを受け入れませんでした。",
  "{machine} could not be reached, so nothing is shown.":
    "{machine} に接続できなかったため、何も表示していません。",
  "No device may open the screen of {machine} without asking.":
    "確認なしで {machine} の画面を開けるデバイスはありません。",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "{machine} の Persi アプリは古すぎるため、どのデバイスを許可しているか確認できません。以下は承認済みのデバイスです。アクセスを取り消したデバイスは、今後拒否されます。",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "{machine} の Persi アプリが応答しませんでした。以下は承認済みのデバイスです。アクセスを取り消したデバイスは、今後拒否されます。",
  "Nothing was taken back": "何も取り消されていません",
  "Not confirmed": "未確認",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine} から応答がなかったため、{device} はまだアクセスできる可能性があります。もう一度お試しください。",
  "Access taken back": "アクセスを取り消しました",
  "{device} has to be allowed again by a person at {machine}.":
    "{device} を再び使うには、{machine} の前にいる人の許可が必要です。",
  "Not taken back for good": "完全には取り消されていません",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine} に保存できなかったため、{device} が後で再びアクセスできる可能性があります。もう一度お試しください。",
  "Refused from now on": "今後は拒否されます",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device} は {machine} の画面を開けません。そちらの Persi がアップデートされると、権限が削除されます。",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device} は {machine} の画面を開けません。そちらの Persi が応答すると、権限が削除されます。",
  "Access taken back by {device}": "{device} からアクセスを取り消しました",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "{machine} の画面を開くには、Touch ID またはこの Mac のパスワードで確認してください。何も開いていません。",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine} は拒否すべきデバイスの一覧を読み取れないため、誰も画面を表示できません。その場にいる人が画面共有をオフにしてから、もう一度オンにする必要があります。",
};
