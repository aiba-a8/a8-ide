#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include <util.h>

int main(int argc, char *argv[]) {
    if (argc != 2 || (strcmp(argv[1], "/bin/zsh") != 0 && strcmp(argv[1], "/bin/bash") != 0)) {
        return 64;
    }

    // The launcher is already a process-group leader. Its child can start a new session.
    pid_t child = fork();
    if (child < 0) {
        perror("fork");
        return 1;
    }
    if (child == 0) {
        if (login_tty(STDIN_FILENO) != 0) {
            perror("login_tty");
            _exit(1);
        }
        execl(argv[1], argv[1], "-l", "-i", (char *)NULL);
        perror(argv[1]);
        _exit(127);
    }

    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    int status;
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) return 1;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
