//! Guest-only loader constructor. It runs after exec has reset dumpability.
//! A project process shares the helper's UID, making separated stdio alone
//! insufficient while the guest can access its own PID namespace's procfs.

#[cfg(not(test))]
#[used]
#[unsafe(link_section = ".init_array")]
static INIT: extern "C" fn() = protect_control_process;

/// Linux session keyrings can outlive a change of namespaces. Remove the
/// workload's keyring syscall interface before it can inherit one.
#[cfg(not(test))]
fn isolate_keyrings() -> bool {
    const LOAD_ABS_WORD: u16 = 0x20;
    const JUMP_EQ: u16 = 0x15;
    const JUMP_GE: u16 = 0x35;
    const RETURN: u16 = 0x06;
    const AUDIT_X86_64: u32 = 0xc000003e;
    const X32_SYSCALL_BIT: u32 = 0x40000000;
    const REFUSE: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    const fn op(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    // seccomp_data starts with the syscall number and audit architecture.
    // A native syscall falls through to allow unless it uses a keyring.
    let mut filter = [
        op(LOAD_ABS_WORD, 0, 0, 4),
        op(JUMP_EQ, 1, 0, AUDIT_X86_64),
        op(RETURN, 0, 0, REFUSE),
        op(LOAD_ABS_WORD, 0, 0, 0),
        op(JUMP_GE, 4, 0, X32_SYSCALL_BIT),
        op(JUMP_EQ, 3, 0, libc::SYS_keyctl as u32),
        op(JUMP_EQ, 2, 0, libc::SYS_add_key as u32),
        op(JUMP_EQ, 1, 0, libc::SYS_request_key as u32),
        op(RETURN, 0, 0, libc::SECCOMP_RET_ALLOW),
        op(RETURN, 0, 0, REFUSE),
    ];
    let program = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
    // SAFETY: The kernel copies the initialized program synchronously. The
    // helper is single-threaded here and Bubblewrap set no-new-privileges.
    unsafe {
        libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER as libc::c_ulong,
            &program as *const libc::sock_fprog,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        ) == 0
    }
}

#[cfg(not(test))]
extern "C" fn protect_control_process() {
    // SAFETY: Linux prctl arguments here are integers. The environment
    // strings are static and NUL-terminated. The loader runs this before
    // Node creates threads. A partial setup exits before any JS can run.
    unsafe {
        if libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) != 0
            || libc::prctl(libc::PR_GET_DUMPABLE, 0, 0, 0, 0) != 0
            || !isolate_keyrings()
            || libc::unsetenv(c"LD_PRELOAD".as_ptr()) != 0
            || libc::setenv(c"KIT_GUEST_CONTROL_LOCKED".as_ptr(), c"1".as_ptr(), 1) != 0
        {
            libc::_exit(125);
        }
    }
}
