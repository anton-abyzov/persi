import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessJa: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "許可すると、そのエージェントが {here} でスレッドを開始できます。許可するまで何も変わりません。",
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
  "Work access from {to} to {from} stays the same.":
    "{to} から {from} への作業権限は変わりません。",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} は {to} の管理キーを使用します。新しいキーの有効期間は 1 年です。ターミナル、ファイル、設定、サインイン、アクセス権、更新、スキルを管理できます。",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "機密ファイルの転送には確認が必要です。ライブ音声用に保存した OpenAI キーは自動で同期されることがあります。",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "まだ応答がありません。後から変更が反映される場合があります。再試行の前にマシン一覧を更新して確認してください。",
  "Refresh Machines and check the result before retrying.":
    "マシン一覧を更新し、結果を確認してから再試行してください。",
  "{from} asks to start work on {to}": "{from} が {to} での作業開始をリクエストしています",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "{device} の Persi から {machine} を開けるようになりました。エージェントの権限は変わりません。",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "このコードで、上のマシンをこのアプリから開けます。エージェントの権限は変わりません。",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "このコードで、このアプリから {machine} を開けます。エージェントがそこで作業を開始する権限は付与されません。",
  "Choose which machine may send work here. A device code only approves app access.":
    "ここに作業を送れるマシンを選択してください。デバイスコードで許可されるのはアプリのアクセスのみです。",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "{from} のエージェントは {to} で「{level}」を上限としてスレッドを開始できます。",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "{to} のすべてのプロジェクトとサインインが許可され、以前の制限は解除されます。",
  "Optional app connection": "任意のアプリ接続",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "このリンクで、{from} の Persi から {to} を開けます。権限に応じてチャット、ターミナル、ファイル、設定、サインインを利用できます。エージェントの権限は変わりません。",
  "Saved access for {machine}": "{machine} の権限を保存しました",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "アクセスはまだ無効です。{machine} のカードで「許可…」を選び、新しい権限を確認してください。",
  "Could not verify agent access from {from} to {to}.":
    "{from} から {to} へのエージェントの権限を確認できませんでした。",
  Optional: "任意",
  "Stopping…": "停止中…",
  "Agent access is unchanged.": "エージェントの権限は変わりません。",
  "Connect app": "アプリを接続",
  "One way": "一方向",
  "Both ways": "双方向",
  "Review this direction in Set up and repair below.":
    "下の「セットアップと修復」でこの方向を確認してください。",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "このアプリを {machine} に接続してプロジェクトを開きます。エージェントの権限は変わりません。",
  "This app can open {machine}’s projects.": "このアプリから {machine} のプロジェクトを開けます。",
  "Allow agents on {from} to start work on {to}":
    "{from} のエージェントが {to} で作業を開始することを許可",
  "Let {from} manage {to}?": "{from} が {to} を管理することを許可しますか？",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "「追加」で {hereLabel} から {machineLabel} を管理できます。そこでエージェントが作業を開始するには別途「許可」を選びます。",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "{machineLabel} で「設定 > マシン」を開き、{hereLabel} のカードで「許可…」を選んでください。",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} はまだリクエストを読んでいません。古いバージョンの Persi ではリクエストが表示されません。",
  "Automatic renewal failed. Persi will retry.": "自動更新に失敗しました。Persi が再試行します。",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "期限切れです。{machine} のカードで「許可…」を選び、新しい権限を確認してください。",
  "Add a management key. You can allow agent work separately.":
    "管理キーを追加します。エージェントの作業は別途許可できます。",
  "Chosen sign-ins": "選択したサインイン",
  "This removes these limits on {to}: {limits}.": "{to} の次の制限が解除されます：{limits}。",
  "Remove limits and allow": "制限を解除して許可",
  "Stop {from} starting work on {to}?": "{from} が {to} で作業を開始できないようにしますか？",
  "To undo, choose Allow… on {machine}’s card.":
    "元に戻すには、{machine} のカードで「許可…」を選びます。",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} は作業の送信を停止しました。{to} から応答がありません。有効期限までアクセス権が表示されます。{to} の「設定 > マシン > ここで作業を実行できるマシン」で取り消してください。",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi は {from} をあなたのマシンとして扱います。別のマシンからの作業を {to} に転送でき、そこでスケジュールの管理権限を得る場合があります。",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "新しいキーを作成すると、以前の停止が解除される場合があります。失効したセッションは復元されません。",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "{to} のすべてのプロジェクトとサインインが利用可能になり、既存の制限が解除される場合があります。",
  "Pair and clear limits": "ペアリングして制限を解除",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} から {to} を管理できます。マシンのカードでエージェントのアクセス権を確認してください。",
  "{machine} now answers at its new address.": "{machine} が新しいアドレスで応答しました。",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "参加用の行を使うと、選択したマシンからこのマシンを管理できます。エージェントの作業は別途許可してください。",
  "This line lets {from} manage {to} once added. Keep it private.":
    "この行を追加すると、{from} から {to} を管理できます。他人に見せないでください。",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "このマシンのエージェントはすでに {machines} で作業を開始できます。ここから新しいマシンを管理するには、そのマシンで参加用の行を作成し、ここに貼り付けます。",
  "Allow agent work separately. A new key can clear existing limits.":
    "エージェントの作業は別途許可してください。新しいキーによって既存の制限が解除される場合があります。",
  "Ends {date}. It does not renew by itself.": "{date} に終了します。自動では更新されません。",
  "Agents on {here} can start work on {there} with {level}.":
    "{here} のエージェントは {there} で {level} の作業を開始できます。",
  "Agents on {here} can start work on {there}.":
    "{here} のエージェントは {there} で作業を開始できます。",
  "This access ends {date}.": "このアクセスは {date} に終了します。",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "延長すると、今から新しい期間が始まります。長さは {there} が決め、通常は 30 日です。残り時間に足されるのではなく、置き換わります。",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "{there} 側での承認は不要で、そこで実行中の作業は続きます。",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} はこのアクセスを自動では更新しないため、延長しなければ終了します。画面共有とリモートロック解除には別の期限があり、変わりません。",
  "Extended. {here} can start work on {there} until {date}.":
    "延長しました。{here} は {date} まで {there} で作業を開始できます。",
  "Extended. {here} can start work on {there}.":
    "延長しました。{here} は {there} で作業を開始できます。",
  "Before this it ended {date}.": "これまでの終了日時は {date} でした。",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "このアクセスは 1 分以内に変更されたため、この変更は送信されませんでした。この行の終了日を確認し、古いままなら 1 分後にもう一度お試しください。",
  "Extended {here}'s access to {there}": "{here} から {there} へのアクセスを延長しました",
  "Extend now": "今すぐ延長",
  "This access changed less than a minute ago. It ends {date}.":
    "このアクセスは 1 分以内に変更されました。{date} に終了します。",
  "This access changed less than a minute ago.": "このアクセスは 1 分以内に変更されました。",
  "Access can change once a minute, so there is nothing more to send now.":
    "アクセスを変更できるのは 1 分に 1 回なので、今は送るものがありません。",
  "Asking {there} for a new term…": "{there} に新しい期間を依頼しています…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "{there} の応答をまだ待っています。接続が遅いと 1 分以上かかることがあります。閉じてもかまいません。結果はこの行に表示されます。",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} には {there} で使える鍵がないため、{there} で作成したワンタイムコードが必要です。先にこの行の下に貼り付けてください。そこで実行中の作業は続きます。",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "この変更は反映されませんでした。「マシン」を更新し、この行を確認してからもう一度お試しください。",
};
