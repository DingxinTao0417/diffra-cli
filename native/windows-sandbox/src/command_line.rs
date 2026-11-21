// Builds the Windows command line of the sandboxed program from its arguments, quoting each argument the way
// Node.js (libuv) does, so the program parses the same arguments as when diffra starts it directly.

use std::ffi::OsString;

/// Join `args` into one command line. Fails on arguments that are not valid Unicode.
pub fn build(args: &[OsString]) -> Result<String, String> {
    let mut line = String::new();
    for (index, arg) in args.iter().enumerate() {
        let arg = arg.to_str().ok_or_else(|| format!("argument {index} is not valid Unicode"))?;
        if index > 0 {
            line.push(' ');
        }
        quote(arg, &mut line);
    }
    Ok(line)
}

// The rules of CommandLineToArgvW and the C runtime: inside quotes, backslashes are literal unless they precede a
// quote, where 2n backslashes and a quote mean n backslashes and the end of the quoted part, and 2n+1 backslashes
// and a quote mean n backslashes and a literal quote.
fn quote(arg: &str, line: &mut String) {
    if arg.is_empty() {
        line.push_str("\"\"");
        return;
    }
    if !arg.contains([' ', '\t', '"']) {
        line.push_str(arg);
        return;
    }
    line.push('"');
    let mut backslashes = 0;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                line.extend(std::iter::repeat('\\').take(backslashes * 2 + 1));
                line.push('"');
                backslashes = 0;
            }
            _ => {
                line.extend(std::iter::repeat('\\').take(backslashes));
                line.push(ch);
                backslashes = 0;
            }
        }
    }
    line.extend(std::iter::repeat('\\').take(backslashes * 2));
    line.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(args: &[&str]) -> String {
        build(&args.iter().map(OsString::from).collect::<Vec<_>>()).unwrap()
    }

    // The expected strings are libuv's documented cases for quote_cmd_arg.
    #[test]
    fn quotes_like_libuv() {
        assert_eq!(line(&["hello\"world"]), r#""hello\"world""#);
        assert_eq!(line(&["hello\"\"world"]), r#""hello\"\"world""#);
        assert_eq!(line(&[r"hello\world"]), r"hello\world");
        assert_eq!(line(&[r"hello\\world"]), r"hello\\world");
        assert_eq!(line(&[r#"hello\"world"#]), r#""hello\\\"world""#);
        assert_eq!(line(&[r#"hello\\"world"#]), r#""hello\\\\\"world""#);
        assert_eq!(line(&[r"hello world\"]), r#""hello world\\""#);
    }

    #[test]
    fn joins_arguments_and_quotes_empty_ones() {
        assert_eq!(
            line(&[r"C:\Program Files\Git\bin\bash.exe", "-c", "", "echo hi"]),
            r#""C:\Program Files\Git\bin\bash.exe" -c "" "echo hi""#
        );
    }
}
