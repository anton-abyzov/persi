import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessKo: PhraseCatalog = {
  "{there} asks to start work here": "{there}에서 여기서 작업을 시작하도록 요청합니다",
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "허용하면 그 에이전트가 {here}에서 스레드를 시작할 수 있습니다. 허용하기 전에는 아무것도 바뀌지 않습니다.",
  "Asked {there}": "{there}에 요청함",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "{there}에서 ‘허용…’을 선택하세요. 진행 상황은 설정 > 머신의 카드에 표시됩니다.",
  "{here} can't start work on {there} any more":
    "{here}에서 더 이상 {there}의 작업을 시작할 수 없습니다",
  "{here} can start work on {there} only until {date}":
    "{here}에서 {there}의 작업을 시작할 수 있는 기간은 {date}까지입니다",
  "Asking…": "요청 중…",
  "Ask {there}": "{there}에 요청",
  "This access does not renew by itself.": "이 접근 권한은 자동으로 갱신되지 않습니다.",
  "Ask {there}, then choose Allow… there.": "{there}에 요청한 다음 그곳에서 ‘허용…’을 선택하세요.",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "{there}에서 설정 > 머신을 열고 {here} 카드에서 ‘허용…’을 선택하세요.",
  "Ask {there} to let {here} start work there": "{here}에서 작업을 시작할 수 있도록 {there}에 요청",
  "Use a code from the terminal": "터미널 코드 사용",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "앱 창이 없는 컴퓨터에만 필요합니다. {there} 터미널의 명령이 코드를 만들며, 그곳 화면에는 표시되지 않습니다. 이 컴퓨터에서만 몇 분 동안 한 번 사용할 수 있습니다.",
  "Code from {there}'s terminal": "{there} 터미널의 코드",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "두 컴퓨터 중 하나가 다른 컴퓨터의 키를 1년 동안 받습니다. 터미널, 파일, 설정, 로그인과 함께 권한, 업데이트, 스킬이 전체 접근 권한으로 포함됩니다. 그곳의 모든 프로젝트와 로그인을 사용할 수 있으며, 이전에 설정한 제한은 해제됩니다. 설정 > 머신에서 변경하거나 중지하세요.",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "{time}에 {there}에 요청했습니다. 아직 읽지 않았으며 1분 정도 걸릴 수 있습니다.",
  "If nothing shows there:": "그곳에 아무것도 나타나지 않으면:",
  "{there} has the request. Choose Allow… there.":
    "{there}에 요청이 도착했습니다. 그곳에서 ‘허용…’을 선택하세요.",
  "{there} chose Not now. You can ask again at {time}.":
    "{there}에서 ‘나중에’를 선택했습니다. {time}에 다시 요청할 수 있습니다.",
  "Could not ask that machine. Refresh, then retry.":
    "그 컴퓨터에 요청하지 못했습니다. 새로 고친 후 다시 시도하세요.",
  "Could not save this answer. Try again.": "이 응답을 저장하지 못했습니다. 다시 시도하세요.",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "이 컴퓨터의 키가 그곳에서 더 이상 작동하지 않아 자동으로 갱신할 수 없습니다. 그 컴퓨터에서 설정 > 머신을 열고 이 컴퓨터의 카드에서 ‘허용…’을 선택하세요.",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "그 컴퓨터가 코드를 받아들이지 않았습니다. 코드는 이 컴퓨터에서만 몇 분 동안 한 번 사용할 수 있습니다. 코드 없이 하려면 그 컴퓨터에서 설정 > 머신을 열고 이 컴퓨터의 카드에서 ‘허용…’을 선택하세요.",
  "Could not save this ask on this machine. Try again.":
    "이 컴퓨터에 요청을 저장하지 못했습니다. 다시 시도하세요.",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "그 컴퓨터에는 이 컴퓨터의 키가 없어 요청을 읽을 수 없습니다. 그 컴퓨터에서 설정 > 머신을 열고 이 컴퓨터를 허용하세요.",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "또한 이 컴퓨터의 키를 1년 동안 받습니다. 터미널, 파일, 설정, 로그인과 함께 권한, 업데이트, 스킬이 포함됩니다. 여기의 모든 프로젝트와 로그인을 사용할 수 있으며, 이전에 설정한 제한은 해제됩니다.",
  "{coordinatorLabel} receives a key to {hereLabel} for a year: terminals, files, settings and sign-ins, plus access, updates and skills. Its work is capped at {cap}. It may use every project and sign-in here; limits set before are cleared. Each secret transfer asks first, on {coordinatorLabel}.":
    "{coordinatorLabel}은(는) {hereLabel}의 키를 1년 동안 받습니다. 터미널, 파일, 설정, 로그인과 함께 권한, 업데이트, 스킬이 포함됩니다. 작업 한도는 {cap}입니다. 여기의 모든 프로젝트와 로그인을 사용할 수 있으며, 이전에 설정한 제한은 해제됩니다. 비밀 전송은 매번 먼저 {coordinatorLabel}에서 확인합니다.",
};
