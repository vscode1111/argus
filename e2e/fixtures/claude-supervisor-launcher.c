#include <windows.h>
#include <process.h>
#include <stdlib.h>

int wmain(int argc, wchar_t **argv) {
    wchar_t node[32768], script[32768];
    if (!GetEnvironmentVariableW(L"CLAUDE_FIXTURE_NODE", node, 32768) ||
        !GetEnvironmentVariableW(L"CLAUDE_FIXTURE_SCRIPT", script, 32768)) return 2;
    const wchar_t **args = calloc((size_t)argc + 3, sizeof(wchar_t *));
    if (!args) return 3;
    args[0] = node; args[1] = script;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    intptr_t result = _wspawnv(_P_WAIT, node, args);
    free(args);
    return (int)result;
}
