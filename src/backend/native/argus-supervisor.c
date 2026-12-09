#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#include <io.h>
#include <stdint.h>
#include <tlhelp32.h>
#include <errno.h>
#include <stdlib.h>

static int print_parent_identity(void) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 8;
    PROCESSENTRY32W entry = {0}; entry.dwSize = sizeof(entry); DWORD parent = 0;
    if (Process32FirstW(snapshot, &entry)) do {
        if (entry.th32ProcessID == GetCurrentProcessId()) { parent = entry.th32ParentProcessID; break; }
    } while (Process32NextW(snapshot, &entry));
    CloseHandle(snapshot);
    if (!parent) return 8;
    HANDLE process = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, parent);
    if (!process) return 8;
    FILETIME created, exited, kernel, user;
    BOOL ok = GetProcessTimes(process, &created, &exited, &kernel, &user) && WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
    CloseHandle(process);
    if (!ok) return 8;
    unsigned long long ticks = ((unsigned long long)created.dwHighDateTime << 32) | created.dwLowDateTime;
    printf("%lu:%llu\n", (unsigned long)parent, ticks); return 0;
}

/* Match the backend's canonical nonzero unsigned decimal PID:creation grammar. */
static BOOL valid_identity(const wchar_t *value) {
    if (*value < L'1' || *value > L'9') return FALSE;
    while (*value >= L'0' && *value <= L'9') value++;
    if (*value++ != L':' || *value < L'1' || *value > L'9') return FALSE;
    while (*value >= L'0' && *value <= L'9') value++;
    return *value == L'\0';
}

/* Succeed only when Windows proves that the recorded incarnation is no longer alive. */
static int check_owner_dead(const wchar_t *identity) {
    wchar_t *end;
    if (!valid_identity(identity)) return 8;
    errno = 0;
    unsigned long pid = wcstoul(identity, &end, 10);
    if (errno || end == identity || *end != L':' || pid <= 4 || pid > MAXDWORD) return 8;
    const wchar_t *time = end + 1;
    errno = 0;
    unsigned long long expected = wcstoull(time, &end, 10);
    if (errno || end == time || *end || !expected) return 8;
    HANDLE process = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!process) return GetLastError() == ERROR_INVALID_PARAMETER ? 0 : 8;
    FILETIME created, exited, kernel, user;
    BOOL times = GetProcessTimes(process, &created, &exited, &kernel, &user);
    DWORD state = WaitForSingleObject(process, 0);
    CloseHandle(process);
    if (!times || (state != WAIT_OBJECT_0 && state != WAIT_TIMEOUT)) return 8;
    unsigned long long actual = ((unsigned long long)created.dwHighDateTime << 32) | created.dwLowDateTime;
    return actual != expected || state == WAIT_OBJECT_0 ? 0 : 8;
}

/* PID plus creation time prevents PID reuse from impersonating the launch owner. */
static HANDLE open_launch_owner(const wchar_t *identity, BOOL throughObserver) {
    wchar_t *end;
    if (!valid_identity(identity)) return NULL;
    errno = 0;
    unsigned long pid = wcstoul(identity, &end, 10);
    if (errno || end == identity || *end != L':' || !pid || pid > MAXDWORD) return NULL;
    const wchar_t *time = end + 1;
    errno = 0;
    unsigned long long expected = wcstoull(time, &end, 10);
    if (errno || end == time || *end || !expected) return NULL;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return NULL;
    PROCESSENTRY32W entry = {0}; entry.dwSize = sizeof(entry);
    BOOL found = FALSE; DWORD parent = 0, observerParent = 0;
    if (Process32FirstW(snapshot, &entry)) do {
        if (entry.th32ProcessID == GetCurrentProcessId()) parent = entry.th32ParentProcessID;
    } while (Process32NextW(snapshot, &entry));
    if (throughObserver && parent && Process32FirstW(snapshot, &entry)) do {
        if (entry.th32ProcessID == parent) { observerParent = entry.th32ParentProcessID; break; }
    } while (Process32NextW(snapshot, &entry));
    found = throughObserver ? observerParent == (DWORD)pid : parent == (DWORD)pid;
    CloseHandle(snapshot);
    if (!found) return NULL;
    HANDLE owner = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!owner) return NULL;
    FILETIME creation, exitTime, kernel, user;
    if (!GetProcessTimes(owner, &creation, &exitTime, &kernel, &user) ||
        (((unsigned long long)creation.dwHighDateTime << 32) | creation.dwLowDateTime) != expected ||
        WaitForSingleObject(owner, 0) != WAIT_TIMEOUT) {
        CloseHandle(owner); return NULL;
    }
    return owner;
}

int wmain(void) {
    wchar_t *command = GetCommandLineW();
    if (*command == L'"') {
        command++;
        while (*command && *command != L'"') command++;
        if (*command) command++;
    } else {
        while (*command && *command != L' ' && *command != L'\t') command++;
    }
    while (*command == L' ' || *command == L'\t') command++;
    if (!*command) { fputs("Missing child command\n", stderr); return 2; }
    if (wcscmp(command, L"--argus-owner-identity-v1") == 0) return print_parent_identity();
    const wchar_t *deadPrefix = L"--argus-owner-dead-v1 ";
    if (wcsncmp(command, deadPrefix, wcslen(deadPrefix)) == 0) return check_owner_dead(command + wcslen(deadPrefix));

    HANDLE evidence = NULL;
    wchar_t evidenceFd[8];
    DWORD evidenceLength = GetEnvironmentVariableW(L"ARGUS_SUPERVISOR_EVIDENCE_FD", evidenceFd, 8);
    if (evidenceLength) {
        if (evidenceLength != 1 || evidenceFd[0] != L'3') { fputs("Invalid evidence channel\n", stderr); return 7; }
        intptr_t value = _get_osfhandle(3);
        if (value == -1 || value == -2) { fputs("Missing evidence channel\n", stderr); return 7; }
        evidence = (HANDLE)value;
        if (evidence == GetStdHandle(STD_INPUT_HANDLE) || evidence == GetStdHandle(STD_OUTPUT_HANDLE) ||
            evidence == GetStdHandle(STD_ERROR_HANDLE) || GetFileType(evidence) != FILE_TYPE_PIPE ||
            !SetHandleInformation(evidence, HANDLE_FLAG_INHERIT, 0)) {
            fputs("Invalid evidence channel\n", stderr); return 7;
        }
    }

    wchar_t ownerIdentity[80];
    SetLastError(ERROR_SUCCESS);
    DWORD ownerLength = GetEnvironmentVariableW(L"ARGUS_SUPERVISOR_OWNER", ownerIdentity, 80);
    BOOL ownerSelected = ownerLength != 0 || GetLastError() != ERROR_ENVVAR_NOT_FOUND;
    wchar_t observerIdentity[80];
    SetLastError(ERROR_SUCCESS);
    DWORD observerLength = GetEnvironmentVariableW(L"ARGUS_SUPERVISOR_OBSERVED_OWNER", observerIdentity, 80);
    BOOL observerSelected = observerLength != 0 || GetLastError() != ERROR_ENVVAR_NOT_FOUND;
    HANDLE owner = NULL;
    if (ownerSelected || observerSelected) {
        if (!evidence || (ownerSelected && observerSelected) ||
            (ownerSelected && (!ownerLength || ownerLength >= 80)) ||
            (observerSelected && (!observerLength || observerLength >= 80)) ||
            !(owner = open_launch_owner(observerSelected ? observerIdentity : ownerIdentity, observerSelected))) {
            fputs("Invalid launch owner\n", stderr); return 8;
        }
    }

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) { fputs("Cannot create process job\n", stderr); return 3; }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        fputs("Cannot configure process job\n", stderr); CloseHandle(job); return 4;
    }

    STARTUPINFOEXW startup = {0}; PROCESS_INFORMATION child = {0};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    SIZE_T attributeBytes = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &attributeBytes);
    startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, attributeBytes);
    if (!startup.lpAttributeList || !InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &attributeBytes)) {
        if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
        fputs("Cannot initialize process attributes\n", stderr); CloseHandle(job); return 4;
    }
    HANDLE jobs[] = { job };
    if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), NULL, NULL)) {
        DeleteProcThreadAttributeList(startup.lpAttributeList); HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
        fputs("Cannot configure process job list\n", stderr); CloseHandle(job); return 4;
    }
    size_t bytes = (wcslen(command) + 1) * sizeof(wchar_t);
    wchar_t *childCommand = HeapAlloc(GetProcessHeap(), 0, bytes);
    if (!childCommand) { DeleteProcThreadAttributeList(startup.lpAttributeList); HeapFree(GetProcessHeap(), 0, startup.lpAttributeList); CloseHandle(job); return 5; }
    memcpy(childCommand, command, bytes);
    BOOL created = CreateProcessW(NULL, childCommand, NULL, NULL, TRUE, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                                  NULL, NULL, &startup.StartupInfo, &child);
    HeapFree(GetProcessHeap(), 0, childCommand);
    DeleteProcThreadAttributeList(startup.lpAttributeList);
    HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    if (!created) {
        fputs("Cannot start child process\n", stderr); CloseHandle(job); return 5;
    }
    if ((owner && WaitForSingleObject(owner, 0) != WAIT_TIMEOUT) || ResumeThread(child.hThread) == (DWORD)-1) {
        TerminateProcess(child.hProcess, 1);
        WaitForSingleObject(child.hProcess, INFINITE);
        CloseHandle(child.hThread); CloseHandle(child.hProcess); CloseHandle(job);
        fputs("Cannot supervise child process\n", stderr); return 6;
    }
    CloseHandle(child.hThread);
    DWORD result = 1;
    HANDLE waits[] = { child.hProcess, owner };
    DWORD observed = owner ? WaitForMultipleObjects(2, waits, FALSE, INFINITE) : WaitForSingleObject(child.hProcess, INFINITE);
    BOOL rootExited = observed == WAIT_OBJECT_0;
    if (rootExited) GetExitCodeProcess(child.hProcess, &result);
    /* This helper launches once. Owner loss seals that launch and drains its job. */
    BOOL ownerLost = owner && (observed == WAIT_OBJECT_0 + 1 ||
        (observed == WAIT_OBJECT_0 && WaitForSingleObject(owner, 0) == WAIT_OBJECT_0));
    if (ownerLost) rootExited = TRUE;
    CloseHandle(child.hProcess);
    if (evidence && rootExited && TerminateJobObject(job, 1)) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        while (QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) {
            if (!accounting.ActiveProcesses) {
                static const char message[] = "ARGUS_JOB_EMPTY_V1\n";
                static const char lostMessage[] = "ARGUS_OWNER_LOST_V1\nARGUS_JOB_EMPTY_V1\n";
                DWORD written = 0;
                if (observerSelected && ownerLost) WriteFile(evidence, lostMessage, sizeof(lostMessage) - 1, &written, NULL);
                else WriteFile(evidence, message, sizeof(message) - 1, &written, NULL);
                break;
            }
            Sleep(10);
        }
    }
    CloseHandle(job);
    if (owner) CloseHandle(owner);
    return (int)result;
}
