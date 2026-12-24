# Workflow-command escaping: https://github.com/actions/toolkit/blob/main/packages/core/src/command.ts
def data: gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A");
def property: data | gsub(":"; "%3A") | gsub(","; "%2C");
