import type { PhraseCatalog } from "../../phrases";

/** Korean: several Persi accounts side by side (2005). */
export const accountSwitcherKo: PhraseCatalog = {
  "Current account": "현재 계정",
  "{count} unread": "읽지 않음 {count}개",
  "Up to five accounts. Remove one to add another.":
    "계정은 다섯 개까지입니다. 다른 계정을 추가하려면 하나를 제거하세요.",
  "Remove an account": "계정 제거",
  "Sign out of all accounts": "모든 계정에서 로그아웃",
  "Remove {name} from this list?": "{name}을(를) 이 목록에서 제거할까요?",
  "Switch to {name}": "{name}(으)로 전환",
  "Could not switch accounts": "계정을 전환하지 못했습니다",
  "That account is no longer on the list.": "그 계정은 더 이상 목록에 없습니다.",
  "Add a Persi account": "Persi 계정 추가",
  "Sign in with the account to add. This browser keeps each account's machines and drafts apart.":
    "추가할 계정으로 로그인하세요. 이 브라우저는 계정마다 컴퓨터와 초안을 따로 보관합니다.",
  "Sign in with the account to add. It gets its own window and local workspace on this computer, and your other accounts stay signed in.":
    "추가할 계정으로 로그인하세요. 이 컴퓨터에 그 계정만의 창과 로컬 작업 공간이 생기고, 다른 계정은 로그인 상태로 유지됩니다.",
  "Back to {name}": "{name}(으)로 돌아가기",
  "This account": "이 계정",
  "{email} is already on this computer": "{email}은(는) 이미 이 컴퓨터에 있습니다",
  "{email} is a separate Persi account": "{email}은(는) 별도의 Persi 계정입니다",
  "This window belongs to another account, so it signed {email} out again. That account has a window of its own.":
    "이 창은 다른 계정의 창이라서 {email}을(를) 다시 로그아웃했습니다. 그 계정에는 자기 창이 있습니다.",
  "This window belongs to another account, so it signed {email} out again. Add it as an account of its own to use it, with its own local workspace.":
    "이 창은 다른 계정의 창이라서 {email}을(를) 다시 로그아웃했습니다. 사용하려면 자기 로컬 작업 공간을 갖는 별도 계정으로 추가하세요.",
  "Stay here": "여기에 머무르기",
  "Add {email} as its own account": "{email}을(를) 별도 계정으로 추가",
  "Add that account": "그 계정 추가",
  "{name} signs out and leaves the account list. Its data stays in this browser: adding the account again brings back its saved machines and drafts.":
    "{name}은(는) 로그아웃되고 계정 목록에서 빠집니다. 데이터는 이 브라우저에 남으며, 계정을 다시 추가하면 저장한 컴퓨터와 초안이 돌아옵니다.",
  "{name} signs out and leaves the account list. Its data stays on this computer: adding the account again brings back its chats, projects and settings.":
    "{name}은(는) 로그아웃되고 계정 목록에서 빠집니다. 데이터는 이 컴퓨터에 남으며, 계정을 다시 추가하면 채팅, 프로젝트, 설정이 돌아옵니다.",
  "It did not open. This window stays as it is.": "열리지 않았습니다. 이 창은 그대로 유지됩니다.",
  "Opening {name}…": "{name} 여는 중…",
  "Opening a window for the new account…": "새 계정의 창을 여는 중…",
  "Adding an account…": "계정 추가 중…",
  "Could not open {name}": "{name}을(를) 열지 못했습니다",
  "Could not add an account": "계정을 추가하지 못했습니다",
  "Sign out of {name}": "{name}에서 로그아웃",
  "{count} unread in other accounts": "다른 계정에 읽지 않음 {count}개",
  "The background service on this computer runs an older Persi that does not know about other accounts. Choose Update at the bottom of the sidebar, then try again.":
    "이 컴퓨터의 백그라운드 서비스가 다른 계정을 모르는 이전 버전의 Persi로 실행 중입니다. 사이드바 아래쪽의 업데이트를 선택한 뒤 다시 시도하세요.",
  "The app did not answer in time. This window stays as it is.":
    "앱이 제때 응답하지 않았습니다. 이 창은 그대로 유지됩니다.",
  "Other accounts open once the background service is updated: choose Update at the bottom of the sidebar.":
    "백그라운드 서비스를 업데이트하면 다른 계정이 열립니다. 사이드바 아래쪽의 업데이트를 선택하세요.",
  "{name} signs out and leaves the account list, and work still running in it stops. Its data stays on this computer: adding the account again brings back its chats, projects and settings.":
    "{name}은(는) 로그아웃되고 계정 목록에서 빠지며, 그 계정에서 아직 실행 중인 작업은 멈춥니다. 데이터는 이 컴퓨터에 남으며, 계정을 다시 추가하면 채팅, 프로젝트, 설정이 돌아옵니다.",
  "Set up in the first account on this computer": "이 컴퓨터의 첫 번째 계정에서 설정합니다",
  "The WSL backend runs in the first account on this computer. Switch to it to change this.":
    "WSL 백엔드는 이 컴퓨터의 첫 번째 계정에서 실행됩니다. 변경하려면 그 계정으로 전환하세요.",
  "This browser could not save its list of accounts, so it signed {email} out again. Allow this site to store data, then sign in again.":
    "이 브라우저가 계정 목록을 저장하지 못해 {email}을(를) 다시 로그아웃했습니다. 이 사이트에 데이터 저장을 허용한 다음 다시 로그인하세요.",
  "Stopped after closing unexpectedly. Choose it to try again.":
    "예기치 않게 종료되어 중지되었습니다. 선택하면 다시 시도합니다.",
};
