// Foreground PTY test double. No vendor CLI, credentials or network.
// Built in the test's temporary directory, outside PATH.
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int main(void) {
    struct termios orig, raw;
    if (tcgetattr(0, &orig)) return 1;
    raw = orig;
    cfmakeraw(&raw);
    if (tcsetattr(0, TCSANOW, &raw)) return 1;
    alarm(60);
    printf("\033[?2004h\033]7501;app=codex:state=working:title=UmV2aWV3IGNhY2hl\007"
           "Reviewing the cache...\r\n");
    fflush(stdout);
    // A key in the terminal is the test's finish signal.
    if (getchar() != 'x') return 1;
    printf("\033]7501;app=codex:state=done:title=UmV2aWV3IGNhY2hl\007Review complete.\r\n");
    fflush(stdout);
    const char want[] = "\033[200~Check the tests\033[201~\r";
    char got[sizeof(want) - 1];
    size_t n = fread(got, 1, sizeof(got), stdin);
    tcsetattr(0, TCSANOW, &orig);
    printf("\033[?2004l\033]7501;app=codex:state=idle\007");
    puts(n == sizeof(got) && !memcmp(got, want, n) ? "FIFO_OK" : "FIFO_ERROR");
    return 0;
}
