//! One password check through PAM, answering one hidden prompt and nothing else.
use crate::unlock::Checked;
use libloading::{Library, Symbol};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::null_mut;

const SUCCESS: c_int = 0;
const CONVERSATION_FAILED: c_int = 19;
const PROMPT_ECHO_OFF: c_int = 1;
const ERROR_TEXT: c_int = 3;
const TEXT_INFO: c_int = 4;
const ITEM_USER: c_int = 2;
const ITEM_REMOTE_HOST: c_int = 4;
/// Says that nobody is at the machine, so a fingerprint reader is not waited for until the check runs
/// out of time. The broker does not know the real address. A number needs no lookup, which the
/// service's network rules would let hang.
const REMOTE_HOST: &CStr = c"0.0.0.0";
const DISALLOW_NULL_PASSWORD: c_int = 1;
/// What PAM says of a password that is wrong or an account that may not sign in: authentication
/// failed, user unknown, too many tries, and the account and password states of `pam_acct_mgmt`.
const REFUSED: [c_int; 7] = [6, 7, 10, 11, 12, 13, 27];

#[repr(C)]
struct Message {
    style: c_int,
    text: *const c_char,
}

#[repr(C)]
struct Response {
    text: *mut c_char,
    code: c_int,
}

#[repr(C)]
struct Conversation {
    talk: unsafe extern "C" fn(
        c_int,
        *const *const Message,
        *mut *mut Response,
        *mut c_void,
    ) -> c_int,
    data: *mut c_void,
}

type Handle = *mut c_void;
type Start =
    unsafe extern "C" fn(*const c_char, *const c_char, *const Conversation, *mut Handle) -> c_int;
type Step = unsafe extern "C" fn(Handle, c_int) -> c_int;
type SetItem = unsafe extern "C" fn(Handle, c_int, *const c_void) -> c_int;
type GetItem = unsafe extern "C" fn(Handle, c_int, *mut *const c_void) -> c_int;

/// What the conversation knows: the password, until it was given once.
struct Answer<'a> {
    password: Option<&'a [u8]>,
}

unsafe extern "C" fn talk(
    count: c_int,
    messages: *const *const Message,
    replies: *mut *mut Response,
    data: *mut c_void,
) -> c_int {
    let Some(count) = usize::try_from(count).ok().filter(|n| (1..=32).contains(n)) else {
        return CONVERSATION_FAILED;
    };
    // SAFETY: Linux-PAM passes `count` message pointers and the data pointer given to pam_start,
    // which outlives the call. PAM frees the replies with free(), so they come from calloc().
    unsafe {
        let answer = &mut *data.cast::<Answer>();
        let list = libc::calloc(count, size_of::<Response>()).cast::<Response>();
        if list.is_null() {
            return CONVERSATION_FAILED;
        }
        for at in 0..count {
            let sound = match (**messages.add(at)).style {
                ERROR_TEXT | TEXT_INFO => true,
                PROMPT_ECHO_OFF => match answer.password.take() {
                    Some(password) => {
                        let text = libc::calloc(password.len() + 1, 1).cast::<u8>();
                        if !text.is_null() {
                            text.copy_from_nonoverlapping(password.as_ptr(), password.len());
                            (*list.add(at)).text = text.cast();
                        }
                        !text.is_null()
                    }
                    None => false,
                },
                _ => false,
            };
            if !sound {
                for reply in 0..count {
                    let text = (*list.add(reply)).text;
                    if !text.is_null() {
                        libc::explicit_bzero(text.cast(), libc::strlen(text));
                        libc::free(text.cast());
                    }
                }
                libc::free(list.cast());
                return CONVERSATION_FAILED;
            }
        }
        *replies = list;
    }
    SUCCESS
}

fn verdict(code: c_int) -> Checked {
    match code {
        SUCCESS => Checked::Right,
        code if REFUSED.contains(&code) => Checked::Wrong,
        _ => Checked::Unavailable,
    }
}

/// Checks a password and that the account may sign in. The password has no zero byte: control
/// characters were refused when it was decoded.
pub fn check(service: &CStr, user: &str, password: &[u8]) -> Checked {
    let Ok(name) = CString::new(user) else {
        return Checked::Unavailable;
    };
    let mut answer = Answer {
        password: Some(password),
    };
    let conversation = Conversation {
        talk,
        data: (&raw mut answer).cast(),
    };
    // SAFETY: Linux-PAM's own library with the signatures of its header. The handle is used only
    // after pam_start succeeded and never after pam_end, and everything it points to outlives it.
    unsafe {
        let Ok(library) = Library::new("libpam.so.0") else {
            return Checked::Unavailable;
        };
        let functions = || -> Result<_, libloading::Error> {
            let start: Symbol<Start> = library.get(b"pam_start\0")?;
            let authenticate: Symbol<Step> = library.get(b"pam_authenticate\0")?;
            let account: Symbol<Step> = library.get(b"pam_acct_mgmt\0")?;
            let set: Symbol<SetItem> = library.get(b"pam_set_item\0")?;
            let item: Symbol<GetItem> = library.get(b"pam_get_item\0")?;
            let end: Symbol<Step> = library.get(b"pam_end\0")?;
            Ok((start, set, authenticate, account, item, end))
        };
        let Ok((start, set, authenticate, account, item, end)) = functions() else {
            return Checked::Unavailable;
        };
        let mut handle = null_mut();
        if start(service.as_ptr(), name.as_ptr(), &conversation, &mut handle) != SUCCESS {
            return Checked::Unavailable;
        }
        let remote = set(handle, ITEM_REMOTE_HOST, REMOTE_HOST.as_ptr().cast());
        if remote != SUCCESS {
            end(handle, remote);
            return Checked::Unavailable;
        }
        let mut code = authenticate(handle, DISALLOW_NULL_PASSWORD);
        if code == SUCCESS {
            code = account(handle, DISALLOW_NULL_PASSWORD);
        }
        let mut result = verdict(code);
        // A module may have signed in someone else than was asked for.
        let mut now = std::ptr::null();
        let same = item(handle, ITEM_USER, &mut now) == SUCCESS
            && !now.is_null()
            && CStr::from_ptr(now.cast()) == name.as_c_str();
        // A fingerprint or a token may satisfy the stack without the password being looked at.
        if !same || answer.password.is_some() {
            result = Checked::Unavailable;
        }
        end(handle, code);
        result
    }
}
