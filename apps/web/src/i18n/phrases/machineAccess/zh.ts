import type { PhraseCatalog } from "../../phrases";

/** Asking another machine to allow this one, and access that ends (2089). */
export const machineAccessZh: PhraseCatalog = {
  "Its agents could then start threads on {here}. Nothing changes until you allow it.":
    "允许后，它的智能体可以在 {here} 上启动对话。在你允许之前，什么都不会改变。",
  "Choose Allow… on {there}. Its card in Settings > Machines follows it.":
    "请在 {there} 上选择“允许…”。“设置 > 机器”中的卡片会显示进展。",
  "{here} can't start work on {there} any more": "{here} 不能再在 {there} 上启动工作",
  "{here} can start work on {there} only until {date}":
    "{here} 只能在 {date} 之前在 {there} 上启动工作",
  "Asking…": "正在请求…",
  "Ask {there}": "请求 {there}",
  "This access does not renew by itself.": "此访问权限不会自动续期。",
  "Ask {there}, then choose Allow… there.": "向 {there} 发出请求，然后在那里选择“允许…”。",
  "On {there}, open Settings > Machines and choose Allow… on {here}'s card.":
    "在 {there} 上打开“设置 > 机器”，然后在 {here} 的卡片上选择“允许…”。",
  "Ask {there} to let {here} start work there": "请求 {there} 允许 {here} 在那里启动工作",
  "Use a code from the terminal": "使用终端中的代码",
  "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.":
    "仅用于没有应用窗口的电脑。代码由 {there} 终端中的命令生成，那里的屏幕不会显示。它只能使用一次，几分钟内有效，且仅限这台电脑。",
  "Code from {there}'s terminal": "{there} 终端中的代码",
  "One of the two machines receives a key to the other for a year: terminals, files, settings and sign-ins, plus access, updates and skills, at Full access. It may use every project and sign-in there; limits set before are cleared. Change or stop it in Settings > Machines.":
    "两台电脑中的一台会获得另一台的密钥，有效期一年：终端、文件、设置和登录，以及权限、更新和技能，拥有完全访问权限。它可以使用那里的所有项目和登录；之前设置的限制会被清除。可在“设置 > 机器”中更改或停止。",
  "Asked {there} at {time}. It has not read this yet, which can take a minute.":
    "已于 {time} 向 {there} 发出请求。对方尚未读取，可能需要一分钟。",
  "If nothing shows there:": "如果那里没有显示任何内容：",
  "{there} has the request. Choose Allow… there.": "{there} 已收到请求。请在那里选择“允许…”。",
  "{there} chose Not now. You can ask again at {time}.":
    "{there} 上选择了“暂不”。你可以在 {time} 再次请求。",
  "Could not ask that machine. Refresh, then retry.": "无法向那台电脑发出请求。请刷新后重试。",
  "Could not save this answer. Try again.": "无法保存此回答。请重试。",
  "This machine's key there does not work any more, so it cannot renew by itself. On that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "这台电脑在那里的密钥已失效，因此无法自动续期。请在那台电脑上打开“设置 > 机器”，然后在这台电脑的卡片上选择“允许…”。",
  "That machine did not accept the code. A code works once, for a few minutes, and only for this machine. Without a code: on that machine, open Settings > Machines and choose Allow… on this machine's card.":
    "那台电脑没有接受该代码。代码只能使用一次，几分钟内有效，且仅限这台电脑。不用代码：在那台电脑上打开“设置 > 机器”，然后在这台电脑的卡片上选择“允许…”。",
  "Could not save this ask on this machine. Try again.": "无法在这台电脑上保存此请求。请重试。",
  "That machine has no key to this one, so it cannot read an ask. On that machine, open Settings > Machines and allow this machine there.":
    "那台电脑没有这台电脑的密钥，因此无法读取请求。请在那台电脑上打开“设置 > 机器”，并在那里允许这台电脑。",
  "It also gets a key to this machine for a year: terminals, files, settings and sign-ins, plus access, updates and skills. It may use every project and sign-in here; limits set before are cleared.":
    "它还会获得这台电脑的密钥，有效期一年：终端、文件、设置和登录，以及权限、更新和技能。它可以使用这里的所有项目和登录；之前设置的限制会被清除。",
  "Work access from {to} to {from} stays the same.": "从 {to} 到 {from} 的工作权限保持不变。",
  "{from} uses a management key for {to}. New keys last a year. The key covers terminals, files, settings, sign-ins, access, updates and skills.":
    "{from} 使用 {to} 的管理密钥。新密钥的有效期为一年。管理范围包括终端、文件、设置、登录、访问权限、更新和技能。",
  "Secret file transfers ask first. A saved OpenAI key for live voice can sync automatically.":
    "传输机密文件前会先请求确认。已保存的实时语音 OpenAI 密钥可能会自动同步。",
  "No reply yet. The change may still take effect. Refresh Machines to check before trying again.":
    "尚未收到回复。更改仍可能生效。请先刷新机器列表并查看结果，再决定是否重试。",
  "Refresh Machines and check the result before retrying.":
    "请刷新机器列表并查看结果，然后再重试。",
  "{from} asks to start work on {to}": "{from} 请求在 {to} 上开始工作",
  "Persi on {device} can now open {machine}. Agent access is unchanged.":
    "{device} 上的 Persi 现在可以打开 {machine}。智能体权限保持不变。",
  "These codes let this app open the machines above. Agent access is unchanged.":
    "使用这些代码，本应用可以打开上面的机器。智能体权限保持不变。",
  "This code lets this app open {machine}. It does not let agents start work there.":
    "使用此代码，本应用可以打开 {machine}。这不会授权智能体在那里开始工作。",
  "Choose which machine may send work here. A device code only approves app access.":
    "选择可以向这里发送工作的机器。设备代码仅授权应用访问。",
  "Agents on {from} can start threads on {to} with up to {level}.":
    "{from} 上的智能体可以在 {to} 上启动线程，权限上限为“{level}”。",
  "This allows every project and sign-in on {to} and clears previous limits.":
    "这将允许使用 {to} 上的所有项目和登录，并清除先前的限制。",
  "Optional app connection": "可选的应用连接",
  "This link lets Persi on {from} open {to}. Depending on your permissions, that includes chats, terminals, files, settings and sign-ins. Agent access is unchanged.":
    "此链接让 {from} 上的 Persi 可以打开 {to}。根据你的权限，可访问聊天、终端、文件、设置和登录。智能体权限保持不变。",
  "Saved access for {machine}": "已保存 {machine} 的访问权限",
  "Access is still off. Choose Allow… on {machine}’s card to review a new grant.":
    "访问权限仍处于关闭状态。请在 {machine} 的卡片上选择“允许…”以查看新的授权。",
  "Could not verify agent access from {from} to {to}.":
    "无法验证从 {from} 到 {to} 的智能体访问权限。",
  Optional: "可选",
  "Stopping…": "正在停止…",
  "Agent access is unchanged.": "智能体权限保持不变。",
  "Connect app": "连接应用",
  "One way": "单向",
  "Both ways": "双向",
  "Review this direction in Set up and repair below.": "请在下方的“设置和修复”中查看此方向。",
  "Connect this app to {machine} to open its projects. Agent access is unchanged.":
    "将本应用连接到 {machine} 以打开其项目。智能体权限保持不变。",
  "This app can open {machine}’s projects.": "本应用可以打开 {machine} 的项目。",
  "Allow agents on {from} to start work on {to}": "允许 {from} 上的智能体在 {to} 上开始工作",
  "Let {from} manage {to}?": "允许 {from} 管理 {to} 吗？",
  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.":
    "“添加”让 {hereLabel} 可以管理 {machineLabel}。要授权智能体在那里开始工作，请另选“允许”。",
  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.":
    "在 {machineLabel} 上打开“设置 > 机器”，在 {hereLabel} 的卡片上选择“允许…”。",
  "{there} has not read this yet. Older versions of Persi cannot show requests.":
    "{there} 尚未读取此请求。旧版 Persi 无法显示请求。",
  "Automatic renewal failed. Persi will retry.": "自动续期失败。Persi 将重试。",
  "Expired. Choose Allow… on {machine}’s card to review a new grant.":
    "已过期。请在 {machine} 的卡片上选择“允许…”以查看新的授权。",
  "Add a management key. You can allow agent work separately.":
    "添加管理密钥。你可以单独允许智能体运行任务。",
  "Chosen sign-ins": "已选登录账号",
  "This removes these limits on {to}: {limits}.": "将移除 {to} 上的以下限制：{limits}。",
  "Remove limits and allow": "移除限制并允许",
  "Stop {from} starting work on {to}?": "阻止 {from} 在 {to} 上开始工作？",
  "To undo, choose Allow… on {machine}’s card.": "如需撤销，请在 {machine} 的卡片上选择“允许…”。",
  "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.":
    "{from} 已停止发送任务。{to} 没有响应。访问权限到期前仍会显示在列表中。请在 {to} 的“设置 > 机器 > 谁可以在这里运行任务”中撤销权限。",
  "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.":
    "Persi 会将 {from} 视为你自己的机器。它可以将其他机器的工作转发到 {to}，也可能获得在该机器上管理计划任务的权限。",
  "Making a new key can lift a previous stop. Old sessions stay revoked.":
    "创建新密钥可能会解除之前的停用设置。已撤销的会话不会恢复。",
  "This gives access to every project and sign-in on {to} and can clear existing limits.":
    "这会授予对 {to} 上所有项目和登录账号的访问权限，并可能移除现有限制。",
  "Pair and clear limits": "配对并移除限制",
  "{from} can manage {to}. Check agent access on the machine card.":
    "{from} 可以管理 {to}。请在机器卡片上查看智能体权限。",
  "{machine} now answers at its new address.": "{machine} 已在新地址响应。",
  "A join line lets the chosen machine manage this one. Allow agent work separately.":
    "加入链接让所选机器可以管理本机。智能体工作需单独授权。",
  "This line lets {from} manage {to} once added. Keep it private.":
    "添加此行后，{from} 可以管理 {to}。请勿泄露此内容。",
  "Agents here can already start work on {machines}. To manage a new machine from here, make the line on that machine and paste it here.":
    "本机上的智能体已可在 {machines} 上发起工作。如果要从这里管理新机器，请在新机器上生成加入链接并粘贴到这里。",
  "Allow agent work separately. A new key can clear existing limits.":
    "智能体工作需单独授权。新密钥可能会移除现有限制。",
  "Ends {date}. It does not renew by itself.": "{date} 结束。不会自动续期。",
  "Agents on {here} can start work on {there} with {level}.":
    "{here} 上的智能体可以在 {there} 上以“{level}”开始工作。",
  "Agents on {here} can start work on {there}.": "{here} 上的智能体可以在 {there} 上开始工作。",
  "This access ends {date}.": "此访问权限将于 {date} 结束。",
  "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.":
    "延长会从现在开始一个新期限。期限长度由 {there} 决定，通常为 30 天。它会替换剩余时间，而不是在其上累加。",
  "Nobody has to approve it on {there}, and work already running there continues.":
    "无需在 {there} 上批准，那里正在运行的工作会继续。",
  "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.":
    "{here} 不会自动续期此访问权限，因此不延长就会结束。屏幕共享和远程解锁有各自的期限，不会改变。",
  "Extended. {here} can start work on {there} until {date}.":
    "已延长。{here} 可以在 {there} 上开始工作，直到 {date}。",
  "Extended. {here} can start work on {there}.": "已延长。{here} 可以在 {there} 上开始工作。",
  "Before this it ended {date}.": "此前的结束时间是 {date}。",
  "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.":
    "此访问权限在不到一分钟前更改过，因此这次更改没有发送。请查看此行的结束日期，如果仍是旧日期，请一分钟后重试。",
  "Extended {here}'s access to {there}": "已延长 {here} 对 {there} 的访问权限",
  "Extend now": "立即延长",
  "This access changed less than a minute ago. It ends {date}.":
    "此访问权限在不到一分钟前更改过。将于 {date} 结束。",
  "This access changed less than a minute ago.": "此访问权限在不到一分钟前更改过。",
  "Access can change once a minute, so there is nothing more to send now.":
    "访问权限每分钟只能更改一次，所以现在没有更多可发送的内容。",
  "Asking {there} for a new term…": "正在向 {there} 请求新期限…",
  "Still waiting for {there}. On a slow connection this can take more than a minute. You can close this: the line shows the result.":
    "仍在等待 {there}。连接较慢时可能需要一分钟以上。可以关闭此窗口：结果会显示在该行。",
  "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.":
    "{here} 在 {there} 上没有可用的密钥，因此需要在 {there} 上生成的一次性代码。请先将其粘贴到此行下方。那里正在运行的工作会继续。",
  "That change did not go through. Refresh Machines and check this line before trying again.":
    "此更改未生效。请刷新“电脑”并查看此行，然后再重试。",
};
