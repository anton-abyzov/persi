import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessJa: PhraseCatalog = {
  "{there} asks to start work here": "{there} がここで作業を開始する許可を求めています",
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "許可すると、そのエージェントが {here} でスレッドを開始できます。許可するまで何も変わりません。",
  "Asked {there}": "{there} に依頼しました",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "{there} で「許可…」を選んでください。状況は「設定 > マシン」のカードに表示されます。",
  "{here} can't start work on {there} any more": "{here} は {there} で作業を開始できなくなりました",
  "{here} can start work on {there} only until {date}":
    "{here} が {there} で作業を開始できるのは {date} までです",
  "Asking…": "依頼中…",
  "Ask {there}": "{there} に依頼",
  "This access does not renew by itself.": "このアクセスは自動では更新されません。",
  "Ask {there}, then choose Allow… there.": "{there} に依頼し、そちらで「許可…」を選んでください。",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "{there} で「設定 > マシン」を開き、{here} のカードで「許可…」を選んでください。",
  "Ask {there} to let {here} start work there":
    "{here} がそこで作業を開始できるよう {there} に依頼",
  "Use a code from the terminal": "ターミナルのコードを使う",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "アプリのウィンドウがないマシン専用です。コードは {there} のターミナルのコマンドで作成し、画面には表示されません。このマシンでのみ、数分間、1 回だけ使えます。",
  "Code from {there}'s terminal": "{there} のターミナルのコード",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "2 台のうち 1 台が、もう 1 台のキーを 1 年間受け取ります。対象はターミナル、ファイル、設定、サインインに加え、アクセス、アップデート、スキルで、フルアクセスです。そこにあるすべてのプロジェクトとサインインを使えます。以前に設定した制限は解除されます。変更や停止は「設定 > マシン」で行えます。",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "{time} に {there} へ依頼しました。まだ読み取られていません。1 分ほどかかることがあります。",
  "If nothing shows there:": "そちらに何も表示されない場合:",
  "{there} has the request. Choose Allow… there.":
    "{there} に依頼が届いています。そちらで「許可…」を選んでください。",
  "{there} chose Not now. You can ask again at {time}.":
    "{there} で「今はしない」が選ばれました。{time} に再度依頼できます。",
  "Could not ask that machine. Refresh, then retry.":
    "そのマシンに依頼できませんでした。更新してからもう一度お試しください。",
  "Could not save this answer. Try again.":
    "この回答を保存できませんでした。もう一度お試しください。",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "このマシンのキーはそのマシンで使えなくなったため、自動で更新できません。そのマシンで「設定 > マシン」を開き、このマシンのカードで「許可…」を選んでください。",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "そのマシンはコードを受け付けませんでした。コードはこのマシンでのみ、数分間、1 回だけ使えます。コードを使わない場合は、そのマシンで「設定 > マシン」を開き、このマシンのカードで「許可…」を選んでください。",
  "Could not save this ask on this machine. Try again.":
    "この依頼をこのマシンに保存できませんでした。もう一度お試しください。",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "そのマシンにはこのマシンのキーがないため、依頼を読み取れません。そのマシンで「設定 > マシン」を開き、このマシンを許可してください。",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "さらに、このマシンのキーを 1 年間受け取ります。対象はターミナル、ファイル、設定、サインインに加え、アクセス、アップデート、スキルです。ここにあるすべてのプロジェクトとサインインを使えます。以前に設定した制限は解除されます。",
  "{coordinatorLabel} receives a key to {hereLabel} for a year: terminals, files, settings and sign-ins, plus access, updates and skills. Its work is capped at {cap}. It may use every project and sign-in here; limits set before are cleared. Each secret transfer asks first, on {coordinatorLabel}.":
    "{coordinatorLabel} は {hereLabel} のキーを 1 年間受け取ります。対象はターミナル、ファイル、設定、サインインに加え、アクセス、アップデート、スキルです。作業の上限は {cap} です。ここにあるすべてのプロジェクトとサインインを使えます。以前に設定した制限は解除されます。シークレットの転送は毎回まず {coordinatorLabel} で確認されます。",
};
