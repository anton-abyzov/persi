import type { PhraseCatalog } from "../../phrases";

/** Korean: who may open another machine's screen, and taking that back (2101). */
export const screenAccessKo: PhraseCatalog = {
  "Asking {machine}…": "{machine}에 확인하는 중…",
  "Refused. Waiting for {machine} to delete its permissions.":
    "거부됨. {machine}에서 권한을 삭제하기를 기다리는 중입니다.",
  "Take back the access of {device}": "{device}의 접근 권한 취소",
  "Take back": "권한 취소",
  "Devices that may open this screen": "이 화면을 열 수 있는 기기",
  "Take back the access of {device}?": "{device}의 접근 권한을 취소할까요?",
  "This is the device you are using. It can no longer open the screen of {machine}. Only a person at {machine} can allow it again.":
    "지금 사용 중인 기기입니다. 더 이상 {machine}의 화면을 열 수 없습니다. {machine} 앞에 있는 사람만 다시 허용할 수 있습니다.",
  "It can no longer view, control or unlock {machine}, and an open view ends. Only a person at {machine} can allow it again.":
    "더 이상 {machine}의 화면을 보거나 제어하거나 잠금 해제할 수 없으며, 열려 있는 화면 보기도 종료됩니다. {machine} 앞에 있는 사람만 다시 허용할 수 있습니다.",
  View: "보기",
  Control: "제어",
  Unlock: "잠금 해제",
  "Login screen": "로그인 화면",
  "Persi on {machine} is too old to show this. Update it there first.":
    "{machine}의 Persi가 너무 오래되어 이 정보를 표시할 수 없습니다. 먼저 그곳에서 업데이트하세요.",
  "{machine} did not accept this device.": "{machine}이(가) 이 기기를 수락하지 않았습니다.",
  "{machine} could not be reached, so nothing is shown.":
    "{machine}에 연결할 수 없어 아무것도 표시하지 않습니다.",
  "No device may open the screen of {machine} without asking.":
    "묻지 않고 {machine}의 화면을 열 수 있는 기기가 없습니다.",
  "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on.":
    "{machine}의 Persi 앱이 너무 오래되어 어떤 기기를 허용하는지 알 수 없습니다. 다음은 승인된 기기입니다. 권한을 취소한 기기는 지금부터 거부됩니다.",
  "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.":
    "{machine}의 Persi 앱이 응답하지 않았습니다. 다음은 승인된 기기입니다. 권한을 취소한 기기는 지금부터 거부됩니다.",
  "Nothing was taken back": "취소된 권한이 없습니다",
  "Not confirmed": "확인되지 않음",
  "{machine} did not answer, so {device} may still have access. Try again.":
    "{machine}이(가) 응답하지 않아 {device}에 아직 접근 권한이 있을 수 있습니다. 다시 시도하세요.",
  "Access taken back": "접근 권한 취소됨",
  "{device} has to be allowed again by a person at {machine}.":
    "{machine} 앞에 있는 사람이 {device}을(를) 다시 허용해야 합니다.",
  "Not taken back for good": "완전히 취소되지 않음",
  "{machine} could not save it, so {device} may get in again later. Try again.":
    "{machine}에 저장하지 못해 {device}이(가) 나중에 다시 접근할 수 있습니다. 다시 시도하세요.",
  "Refused from now on": "지금부터 거부됨",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there.":
    "{device}에서 {machine}의 화면을 열 수 없습니다. 그곳의 Persi가 업데이트되면 권한이 삭제됩니다.",
  "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.":
    "{device}에서 {machine}의 화면을 열 수 없습니다. 그곳의 Persi가 응답하면 권한이 삭제됩니다.",
  "Access taken back by {device}": "{device}에서 접근 권한을 취소함",
  "Confirm with Touch ID or this Mac's password to open the screen of {machine}. Nothing was opened.":
    "{machine}의 화면을 열려면 Touch ID 또는 이 Mac의 암호로 확인하세요. 아무것도 열리지 않았습니다.",
  "{machine} cannot read which devices it has to refuse, so nobody can view it. A person there has to turn screen sharing off and on again.":
    "{machine}에서 거부할 기기 목록을 읽을 수 없어 아무도 화면을 볼 수 없습니다. 그곳에 있는 사람이 화면 공유를 껐다가 다시 켜야 합니다.",
};
