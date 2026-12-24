//! `persi-screen-broker`: see `docs` in each module. One program with a step for each job.
#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    use persi_screen_broker::linux::{agent, broker, link, password, relock, setup};
    use std::path::Path;
    use std::process::ExitCode;

    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let words: Option<Vec<&str>> = args.iter().map(|arg| arg.to_str()).collect();
    let finish = |result: Result<(), setup::Failure>| match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            // One plain line: the app shows it.
            let line: Vec<_> = failure.message().split_whitespace().collect();
            eprintln!("{}", line.join(" "));
            ExitCode::from(failure.exit_code())
        }
    };
    match words.unwrap_or_default().as_slice() {
        ["run", app, rules] => ExitCode::from(broker::run(Path::new(app), Path::new(rules))),
        ["start-rules", app, rules, uid, gid] => {
            let (Ok(uid @ 1..), Ok(gid @ 1..)) = (uid.parse(), gid.parse()) else {
                return ExitCode::from(2);
            };
            let error = link::become_rules(Path::new(app), Path::new(rules), uid, gid);
            eprintln!("the rules did not start: {error}");
            ExitCode::FAILURE
        }
        ["start-windows", app, agent] => {
            let agent = agent.parse().unwrap_or(0);
            let error = agent::become_windows(Path::new(app), agent);
            eprintln!("the windows did not start: {error}");
            ExitCode::FAILURE
        }
        ["check-password"] => ExitCode::from(password::run().exit_code()),
        ["relock-if-armed"] => match relock::run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        },
        ["enable"] => finish(setup::enable()),
        ["disable"] => finish(setup::disable()),
        ["agent", app] => {
            agent::run(Path::new(app));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!(
                "usage: persi-screen-broker run APP RULES | enable | disable | check-password | \
                 relock-if-armed | agent APP"
            );
            ExitCode::from(2)
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("persi-screen-broker runs on Linux only");
    std::process::exit(2);
}
