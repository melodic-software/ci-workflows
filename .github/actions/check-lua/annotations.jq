include "workflow-command" {"search": "../_shared"};

def annotation($level; $rule):
  "::\($level) file=\(.file | property),line=\(.line),col=\(.column),title=\($rule | property)::"
  + ("\(.file):\(.line):\(.column): \($rule): \(.message)" | data);

def unformatted:
  {file, line: (.mismatches[0].original_start_line + 1), column: 1, message: "not formatted"}
  | annotation("error"; "StyLua");

def stylua_errors: if type == "array" then .[] else . end;

def stylua_syntax_error:
  stylua_errors
  | select(.type == "parse_error")
  | {file: .filename, line: .location.start_line, column: .location.start_column, message}
  | annotation("error"; "StyLua parse_error");

def stylua_cause: stylua_errors | select(.type != "parse_error") | .message;

def selene_finding:
  .code as $rule
  | .message as $message
  | .primary_label
  | {file: .filename, line: (.span.start_line + 1), column: (.span.start_column + 1), $message}
  | annotation(if $rule == "parse_error" then "error" else $level end; "selene \($rule)");

if $report == "unformatted" then unformatted
elif $report == "stylua_syntax_error" then stylua_syntax_error
elif $report == "stylua_cause" then stylua_cause
elif $report == "selene_finding" then selene_finding
else error("annotations.jq has no report \($report)") end
