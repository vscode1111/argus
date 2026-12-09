#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

/* Synthetic proof fixture: this program is not installed or used by Argus. */
static int root(const wchar_t *marker) {
    wchar_t exe[MAX_PATH], command[32768];
    if (!GetModuleFileNameW(NULL, exe, MAX_PATH)) return 20;
    if (_snwprintf(command, 32768, L"\"%ls\" leaf \"%ls\"", exe, marker) < 0) return 21;
    STARTUPINFOW info = {0}; PROCESS_INFORMATION leaf = {0}; info.cb = sizeof(info);
    if (!CreateProcessW(exe, command, NULL, NULL, TRUE, 0, NULL, NULL, &info, &leaf)) return 22;
    CloseHandle(leaf.hThread); CloseHandle(leaf.hProcess);
    Sleep(INFINITE); return 0;
}

int wmain(int argc, wchar_t **argv) {
    if (argc == 3 && wcscmp(argv[1], L"leaf") == 0) {
        FILE *file = _wfopen(argv[2], L"w"); if (!file) return 23;
        fprintf(file, "%lu\n", (unsigned long)GetCurrentProcessId()); fclose(file);
        Sleep(INFINITE); return 0;
    }
    if (argc == 3 && wcscmp(argv[1], L"root") == 0) return root(argv[2]);
    if (argc != 4) return 2;
    DWORD pid = wcstoul(argv[1], NULL, 10);
    HANDLE owner = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!owner || GetProcessId(owner) != pid || WaitForSingleObject(owner, 0) != WAIT_TIMEOUT) return 3;
    HANDLE job = CreateJobObjectW(NULL, NULL); if (!job) return 4;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 5;
    SECURITY_ATTRIBUTES security = { sizeof(security), NULL, TRUE };
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, NULL);
    if (nul == INVALID_HANDLE_VALUE || !SetHandleInformation(GetStdHandle(STD_INPUT_HANDLE), HANDLE_FLAG_INHERIT, 0) ||
        !SetHandleInformation(GetStdHandle(STD_OUTPUT_HANDLE), HANDLE_FLAG_INHERIT, 0)) return 6;
    STARTUPINFOEXW info = {0}; PROCESS_INFORMATION child = {0};
    info.StartupInfo.cb = sizeof(info); info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    info.StartupInfo.hStdInput = nul; info.StartupInfo.hStdOutput = nul; info.StartupInfo.hStdError = nul;
    SIZE_T size = 0; InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    info.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!info.lpAttributeList || !InitializeProcThreadAttributeList(info.lpAttributeList, 1, 0, &size)) return 7;
    HANDLE jobs[] = { job };
    if (!UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), NULL, NULL)) return 8;
    wchar_t exe[MAX_PATH], command[32768];
    if (!GetModuleFileNameW(NULL, exe, MAX_PATH) || _snwprintf(command, 32768, L"\"%ls\" root \"%ls\"", exe, argv[2]) < 0) return 9;
    BOOL made = CreateProcessW(exe, command, NULL, NULL, TRUE, CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT, NULL, NULL, &info.StartupInfo, &child);
    DeleteProcThreadAttributeList(info.lpAttributeList); HeapFree(GetProcessHeap(), 0, info.lpAttributeList); CloseHandle(nul);
    if (!made) return 10;
    if (ResumeThread(child.hThread) == (DWORD)-1) { TerminateJobObject(job, 1); return 11; }
    CloseHandle(child.hThread); CloseHandle(child.hProcess);
    printf("ARMED %lu\n", (unsigned long)pid); fflush(stdout);
    if (WaitForSingleObject(owner, INFINITE) != WAIT_OBJECT_0) return 12;
    fputs("OWNER_LOST\n", stdout); fflush(stdout);
    int action;
    while ((action = getchar()) != EOF && action != 'C') {
        if (action == 'L') { fputs("SEALED\n", stdout); fflush(stdout); }
    }
    if (action != 'C' || !TerminateJobObject(job, 1)) return 13;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
    HANDLE query = wcscmp(argv[3], L"fail-query") == 0 ? INVALID_HANDLE_VALUE : job;
    for (;;) {
        if (!QueryInformationJobObject(query, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) return 14;
        if (accounting.ActiveProcesses == 0) { fputs("JOB_ZERO\n", stdout); fflush(stdout); break; }
        Sleep(10);
    }
    CloseHandle(job); CloseHandle(owner); return 0;
}
