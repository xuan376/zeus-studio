// Minimal Windows Job Object wrapper using koffi (FFI), no native build.
// Verified against Windows 11 / Node 24 (see test-killtree.js output).
const koffi = require('koffi');
const kernel32 = koffi.load('kernel32.dll');

const JOBOBJECT_BASIC_LIMIT_INFORMATION = koffi.struct('JOBOBJECT_BASIC_LIMIT_INFORMATION', {
  PerProcessUserTimeLimit: 'int64',
  PerJobUserTimeLimit: 'int64',
  LimitFlags: 'uint32',
  MinimumWorkingSetSize: 'uintptr',
  MaximumWorkingSetSize: 'uintptr',
  ActiveProcessLimit: 'uint32',
  Affinity: 'uintptr',
  PriorityClass: 'uint32',
  SchedulingClass: 'uint32',
});
const IO_COUNTERS = koffi.struct('IO_COUNTERS', {
  ReadOperationCount: 'uint64', WriteOperationCount: 'uint64', OtherOperationCount: 'uint64',
  ReadTransferCount: 'uint64', WriteTransferCount: 'uint64', OtherTransferCount: 'uint64',
});
const JOBOBJECT_EXTENDED_LIMIT_INFORMATION = koffi.struct('JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
  BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
  IoInfo: IO_COUNTERS,
  ProcessMemoryLimit: 'uintptr',
  JobMemoryLimit: 'uintptr',
  PeakProcessMemoryUsed: 'uintptr',
  PeakJobMemoryUsed: 'uintptr',
});

const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;

const CreateJobObjectW = kernel32.func('void * __stdcall CreateJobObjectW(void *lpJobAttributes, const char16_t *lpName)');
const SetInformationJobObject = kernel32.func('int __stdcall SetInformationJobObject(void *hJob, int JobObjectInformationClass, JOBOBJECT_EXTENDED_LIMIT_INFORMATION *lpJobObjectInformation, uint32 cbJobObjectInformationLength)');
const AssignProcessToJobObject = kernel32.func('int __stdcall AssignProcessToJobObject(void *hJob, void *hProcess)');
const OpenProcess = kernel32.func('void * __stdcall OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)');
const TerminateJobObject = kernel32.func('int __stdcall TerminateJobObject(void *hJob, uint32 uExitCode)');
const CloseHandle = kernel32.func('int __stdcall CloseHandle(void *hObject)');
const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');

class JobObject {
  constructor(name) {
    this.handle = CreateJobObjectW(null, name || null);
    if (!this.handle) throw new Error('CreateJobObjectW failed: ' + GetLastError());
    const info = {
      BasicLimitInformation: {
        PerProcessUserTimeLimit: 0, PerJobUserTimeLimit: 0,
        LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        MinimumWorkingSetSize: 0, MaximumWorkingSetSize: 0,
        ActiveProcessLimit: 0, Affinity: 0, PriorityClass: 0, SchedulingClass: 0,
      },
      IoInfo: { ReadOperationCount: 0, WriteOperationCount: 0, OtherOperationCount: 0, ReadTransferCount: 0, WriteTransferCount: 0, OtherTransferCount: 0 },
      ProcessMemoryLimit: 0, JobMemoryLimit: 0, PeakProcessMemoryUsed: 0, PeakJobMemoryUsed: 0,
    };
    const ok = SetInformationJobObject(this.handle, JobObjectExtendedLimitInformation, info, koffi.sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    if (!ok) throw new Error('SetInformationJobObject failed: ' + GetLastError());
    this._closed = false;
  }
  assign(pid) {
    const h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
    if (!h) throw new Error('OpenProcess(' + pid + ') failed: ' + GetLastError());
    try {
      const ok = AssignProcessToJobObject(this.handle, h);
      if (!ok) throw new Error('AssignProcessToJobObject(' + pid + ') failed: ' + GetLastError());
    } finally { CloseHandle(h); }
  }
  terminate(exitCode = 1) {
    if (this._closed) return;
    TerminateJobObject(this.handle, exitCode);
  }
  close() {
    if (this._closed) return;
    this._closed = true;
    CloseHandle(this.handle);
  }
}
module.exports = { JobObject, koffi };
