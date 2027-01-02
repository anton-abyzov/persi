import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessKo: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "허용하면 그 에이전트가 {here}에서 스레드를 시작할 수 있습니다. 허용하기 전에는 아무것도 바뀌지 않습니다.",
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
  "Work access from {to} to {from} stays the same.":
    "{to}에서 {from}(으)로 작업을 보내는 권한은 그대로입니다.",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from}에서 {to}의 관리 키를 사용합니다. 새 키는 1년간 유효합니다. 터미널, 파일, 설정, 로그인, 액세스 권한, 업데이트 및 스킬을 관리할 수 있습니다.",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "비밀 파일 전송 전에는 승인을 요청합니다. 실시간 음성용으로 저장된 OpenAI 키는 자동으로 동기화될 수 있습니다.",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "아직 응답이 없습니다. 나중에 변경 사항이 적용될 수 있습니다. 다시 시도하기 전에 머신 목록을 새로 고쳐 확인하세요.",
  "Refresh Machines and check the result before retrying.":
    "머신 목록을 새로 고치고 결과를 확인한 다음 다시 시도하세요.",
  "{from} asks to start work on {to}": "{from}에서 {to}에 작업 시작을 요청했습니다",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "이제 {device}의 Persi에서 {machine}을(를) 열 수 있습니다. 에이전트 권한은 그대로입니다.",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "이 코드를 사용하면 이 앱에서 위의 머신을 열 수 있습니다. 에이전트 권한은 그대로입니다.",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "이 코드로 이 앱에서 {machine}을(를) 열 수 있습니다. 에이전트가 그곳에서 작업을 시작할 권한은 부여되지 않습니다.",
  "Choose which machine may send work here. A device code only approves app access.":
    "여기에 작업을 보낼 수 있는 머신을 선택하세요. 기기 코드는 앱 액세스만 승인합니다.",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "{from}의 에이전트가 {to}에서 최대 {level} 권한으로 스레드를 시작할 수 있습니다.",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "{to}의 모든 프로젝트와 로그인을 허용하고 이전 제한을 해제합니다.",
  "Optional app connection": "선택적 앱 연결",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "이 링크로 {from}의 Persi에서 {to}을(를) 열 수 있습니다. 권한에 따라 채팅, 터미널, 파일, 설정, 로그인을 사용할 수 있습니다. 에이전트 권한은 그대로입니다.",
  "Saved access for {machine}": "{machine}의 권한을 저장했습니다",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "아직 액세스가 꺼져 있습니다. {machine} 카드에서 ‘허용…’을 선택해 새 권한을 검토하세요.",
  "Could not verify agent access from {from} to {to}.":
    "{from}에서 {to}(으)로의 에이전트 권한을 확인하지 못했습니다.",
  Optional: "선택 사항",
  "Stopping…": "중지 중…",
  "Agent access is unchanged.": "에이전트 권한은 그대로입니다.",
  "Connect app": "앱 연결",
  "One way": "단방향",
  "Both ways": "양방향",
  "Review this direction in Set up and repair below.":
    "아래 ‘설정 및 복구’에서 이 방향을 확인하세요.",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "이 앱을 {machine}에 연결해 프로젝트를 여세요. 에이전트 권한은 그대로입니다.",
  "This app can open {machine}’s projects.": "이 앱에서 {machine}의 프로젝트를 열 수 있습니다.",
  "Allow agents on {from} to start work on {to}":
    "{from}의 에이전트가 {to}에서 작업을 시작하도록 허용",
  "Let {from} manage {to}?": "{from}에서 {to}을(를) 관리하도록 허용할까요?",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "‘추가’를 선택하면 {hereLabel}에서 {machineLabel}을(를) 관리할 수 있습니다. 에이전트가 그곳에서 작업을 시작하려면 별도로 ‘허용’을 선택하세요.",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "{machineLabel}에서 설정 > 머신을 열고 {hereLabel} 카드에서 ‘허용…’을 선택하세요.",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there}에서 아직 요청을 읽지 않았습니다. 이전 버전의 Persi는 요청을 표시할 수 없습니다.",
  "Automatic renewal failed. Persi will retry.":
    "자동 갱신에 실패했습니다. Persi에서 다시 시도합니다.",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "만료되었습니다. {machine} 카드에서 ‘허용…’을 선택해 새 권한을 검토하세요.",
  "Add a management key. You can allow agent work separately.":
    "관리 키를 추가합니다. 에이전트 작업은 별도로 허용할 수 있습니다.",
  "Chosen sign-ins": "선택한 로그인",
  "This removes these limits on {to}: {limits}.": "{to}에서 다음 제한이 해제됩니다: {limits}.",
  "Remove limits and allow": "제한 해제 및 허용",
  "Stop {from} starting work on {to}?": "{from}에서 {to}의 작업을 시작하지 못하게 할까요?",
  "To undo, choose Allow… on {machine}’s card.":
    "되돌리려면 {machine} 카드에서 허용…을 선택하세요.",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from}에서 작업 전송을 중지했습니다. {to}에서 응답이 없습니다. 만료될 때까지 권한이 표시됩니다. {to}의 설정 > 머신 > 여기서 작업을 실행할 수 있는 머신에서 권한을 취소하세요.",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi는 {from}을 내 컴퓨터로 취급합니다. 다른 컴퓨터의 작업을 {to}(으)로 전달할 수 있으며 그곳에서 일정을 관리할 권한을 얻을 수도 있습니다.",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "새 키를 만들면 이전에 중지한 권한이 다시 열릴 수 있습니다. 취소한 세션은 복구되지 않습니다.",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "{to}의 모든 프로젝트와 로그인에 접근할 수 있게 되며 기존 제한이 해제될 수 있습니다.",
  "Pair and clear limits": "페어링하고 제한 해제",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from}에서 {to}을(를) 관리할 수 있습니다. 컴퓨터 카드에서 에이전트 권한을 확인하세요.",
  "{machine} now answers at its new address.": "{machine}에서 새 주소로 응답합니다.",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "참여 코드를 사용하면 선택한 컴퓨터에서 이 컴퓨터를 관리할 수 있습니다. 에이전트 작업은 별도로 허용하세요.",
  "This line lets {from} manage {to} once added. Keep it private.":
    "이 코드를 추가하면 {from}에서 {to}을(를) 관리할 수 있습니다. 다른 사람에게 공개하지 마세요.",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "이 컴퓨터의 에이전트는 이미 {machines}에서 작업을 시작할 수 있습니다. 여기에서 새 컴퓨터를 관리하려면 새 컴퓨터에서 참여 코드를 만들어 여기에 붙여넣으세요.",
  "Allow agent work separately. A new key can clear existing limits.":
    "에이전트 작업은 별도로 허용하세요. 새 키를 만들면 기존 제한이 해제될 수 있습니다.",
  "Ends {date}. It does not renew by itself.": "{date}에 끝납니다. 자동으로 갱신되지 않습니다.",
  "Agents on {here} can start work on {there} with {level}.":
    "{here}의 에이전트는 {there}에서 {level}(으)로 작업을 시작할 수 있습니다.",
  "Agents on {here} can start work on {there}.":
    "{here}의 에이전트는 {there}에서 작업을 시작할 수 있습니다.",
  "This access ends {date}.": "이 액세스는 {date}에 끝납니다.",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "연장하면 지금부터 새 기간이 시작됩니다. 길이는 {there}에서 정하며 보통 30일입니다. 남은 시간에 더해지는 것이 아니라 남은 시간을 대체합니다.",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "{there}에서 승인할 필요가 없으며, 그곳에서 이미 실행 중인 작업은 계속됩니다.",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here}은(는) 이 액세스를 자동으로 갱신하지 않으므로 연장하지 않으면 끝납니다. 화면 공유와 원격 잠금 해제는 기한이 따로 있으며 바뀌지 않습니다.",
  "Extended. {here} can start work on {there} until {date}.":
    "연장했습니다. {here}은(는) {date}까지 {there}에서 작업을 시작할 수 있습니다.",
  "Extended. {here} can start work on {there}.":
    "연장했습니다. {here}은(는) {there}에서 작업을 시작할 수 있습니다.",
  "Before this it ended {date}.": "이전에는 {date}에 끝났습니다.",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "이 액세스는 1분 이내에 변경되어 이번 변경은 보내지 않았습니다. 이 줄의 종료 날짜를 확인하고, 그대로라면 1분 뒤에 다시 시도하세요.",
  "Extended {here}'s access to {there}": "{here}의 {there} 액세스를 연장했습니다",
  "Extend now": "지금 연장",
  "This access changed less than a minute ago. It ends {date}.":
    "이 액세스는 1분 이내에 변경되었습니다. {date}에 끝납니다.",
  "This access changed less than a minute ago.": "이 액세스는 1분 이내에 변경되었습니다.",
  "Access can change once a minute, so there is nothing more to send now.":
    "액세스는 1분에 한 번만 변경할 수 있으므로 지금은 더 보낼 것이 없습니다.",
  "Asking {there} for a new term…": "{there}에 새 기간을 요청하는 중…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "아직 {there}을(를) 기다리고 있습니다. 연결이 느리면 1분 넘게 걸릴 수 있습니다. 닫아도 됩니다. 결과는 이 줄에 표시됩니다.",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here}에는 {there}에서 쓸 수 있는 키가 없어 {there}에서 만든 일회용 코드가 필요합니다. 먼저 이 줄 아래에 붙여 넣으세요. 그곳에서 이미 실행 중인 작업은 계속됩니다.",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "이 변경은 적용되지 않았습니다. 컴퓨터를 새로 고치고 이 줄을 확인한 뒤 다시 시도하세요.",
};
