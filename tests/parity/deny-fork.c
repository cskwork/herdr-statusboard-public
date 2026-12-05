#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>

/* Simulate the observed wait status if the provider goes through fork again. */
__attribute__((constructor)) static void record_load(void) {
    const char *path = getenv("PARITY_FORK_MARKER");
    if (path != NULL) {
        int fd = open(path, O_WRONLY | O_CREAT | O_CLOEXEC, 0600);
        if (fd >= 0) close(fd);
    }
}

static pid_t deny_fork_child(void) {
    pid_t pid = fork();
    if (pid == 0) kill(getpid(), SIGKILL);
    return pid;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct { const void *replacement; const void *original; } entry = {
    (const void *)&deny_fork_child, (const void *)&fork,
};
