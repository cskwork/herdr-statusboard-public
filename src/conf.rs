//! Reads the bash-syntax config without bash, for Windows. Only what the examples use:
//! `NAME=value` and `export NAME=value` with '…', "…" and unquoted values, `$NAME`,
//! `${NAME}` and `${NAME:-word}`, a leading `~`, comments, and
//! `NAME=$(cat <<'EOF'` … `EOF` `)` blocks. Anything else is an error naming the line.
//! Two departures from bash keep Windows paths whole: a backslash in the `word` of
//! `${NAME:-word}` stays (bash drops it outside double quotes), and `~\` expands like `~/`.
//! The `word` ends at the first `}`.
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::HashMap;

struct Parser<'a> {
    chars: Vec<char>,
    at: usize,
    line: usize,
    assigned: HashMap<String, String>,
    env: &'a dyn Fn(&str) -> Option<String>,
}

const UNSUPPORTED: &str = "Windows에서는 변수 대입(NAME=값)과 $(cat <<'EOF' … EOF) 묶음만 읽습니다";

impl Parser<'_> {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += 1;
        if c == '\n' {
            self.line += 1;
        }
        Some(c)
    }

    fn rest_starts(&self, text: &str) -> bool {
        text.chars()
            .enumerate()
            .all(|(i, c)| self.chars.get(self.at + i) == Some(&c))
    }

    fn fail<T>(&self, line: usize) -> Result<T, String> {
        Err(format!("{line}: {UNSUPPORTED}"))
    }

    fn get(&self, name: &str) -> String {
        self.assigned
            .get(name)
            .cloned()
            .or_else(|| (self.env)(name))
            .unwrap_or_default()
    }

    fn skip_comment(&mut self) {
        while self.peek().is_some_and(|c| c != '\n') {
            self.next();
        }
    }

    fn name(&mut self) -> String {
        let mut name = String::new();
        while let Some(c) = self.peek() {
            let ok =
                c == '_' || c.is_ascii_alphabetic() || (!name.is_empty() && c.is_ascii_digit());
            if !ok {
                break;
            }
            name.push(c);
            self.next();
        }
        name
    }

    /// After `$`: `NAME`, `{NAME}` or `{NAME:-word}`. A lone `$` stays as it is.
    fn expansion(&mut self, start: usize) -> Result<String, String> {
        if self.peek() == Some('{') {
            self.next();
            let name = self.name();
            if name.is_empty() {
                return self.fail(start);
            }
            let fallback = if self.rest_starts(":-") {
                self.next();
                self.next();
                let mut word = String::new();
                while let Some(c) = self.peek().filter(|c| *c != '}' && *c != '\n') {
                    self.next();
                    if c == '$' {
                        let value = self.expansion(start)?;
                        word.push_str(&value);
                    } else if matches!(c, '`' | '"' | '\'') {
                        // A backslash stays, as in "${NAME:-C:\dir}": Windows paths use it.
                        return self.fail(start);
                    } else {
                        word.push(c);
                    }
                }
                Some(word)
            } else {
                None
            };
            if self.next() != Some('}') {
                return self.fail(start);
            }
            let value = self.get(&name);
            return Ok(match fallback {
                Some(word) if value.is_empty() => word,
                _ => value,
            });
        }
        let name = self.name();
        if name.is_empty() {
            if self.peek() == Some('(') {
                return self.fail(start);
            }
            return Ok("$".to_owned());
        }
        Ok(self.get(&name))
    }

    /// `$(cat <<'EOF'` with the `$(` already read: the block up to the `EOF` line and `)`.
    fn heredoc(&mut self, start: usize) -> Result<String, String> {
        while self.peek().is_some_and(|c| c == ' ' || c == '\t') {
            self.next();
        }
        if !self.rest_starts("cat") {
            return self.fail(start);
        }
        self.at += 3;
        while self.peek().is_some_and(|c| c == ' ' || c == '\t') {
            self.next();
        }
        if !self.rest_starts("<<") {
            return self.fail(start);
        }
        self.at += 2;
        while self.peek().is_some_and(|c| c == ' ' || c == '\t') {
            self.next();
        }
        let quote = self.peek().filter(|c| *c == '\'' || *c == '"');
        if quote.is_some() {
            self.next();
        }
        let delimiter = self.name();
        if delimiter.is_empty() || (quote.is_some() && self.next() != quote) {
            return self.fail(start);
        }
        while self.peek().is_some_and(|c| c == ' ' || c == '\t') {
            self.next();
        }
        if self.next() != Some('\n') {
            return self.fail(start);
        }
        let mut lines = Vec::new();
        loop {
            if self.peek().is_none() {
                return self.fail(start);
            }
            let mut line = String::new();
            while let Some(c) = self.peek().filter(|c| *c != '\n') {
                line.push(c);
                self.next();
            }
            self.next();
            if line == delimiter {
                break;
            }
            lines.push(line);
        }
        while self.peek().is_some_and(char::is_whitespace) {
            self.next();
        }
        if self.next() != Some(')') {
            return self.fail(start);
        }
        let mut body = String::new();
        for line in lines {
            if quote.is_some() {
                body.push_str(&line);
            } else {
                body.push_str(&self.expand_line(&line, start)?);
            }
            body.push('\n');
        }
        // Command substitution drops the trailing newlines.
        Ok(body.trim_end_matches('\n').to_owned())
    }

    /// An unquoted here-document line: `$NAME` expands and `\$`, `\\`, `` \` `` escape.
    fn expand_line(&mut self, line: &str, start: usize) -> Result<String, String> {
        let mut sub = Parser {
            chars: line.chars().collect(),
            at: 0,
            line: start,
            assigned: std::mem::take(&mut self.assigned),
            env: self.env,
        };
        let mut out = String::new();
        let result = loop {
            match sub.next() {
                None => break Ok(out),
                Some('\\') if sub.peek().is_some_and(|c| matches!(c, '$' | '\\' | '`')) => {
                    out.push(sub.next().unwrap_or_default());
                }
                Some('$') => match sub.expansion(start) {
                    Ok(value) => out.push_str(&value),
                    Err(err) => break Err(err),
                },
                Some('`') => break sub.fail(start),
                Some(c) => out.push(c),
            }
        };
        self.assigned = sub.assigned;
        result
    }

    fn value(&mut self, start: usize) -> Result<String, String> {
        let mut out = String::new();
        if self.peek() == Some('~')
            && matches!(
                self.chars.get(self.at + 1),
                None | Some('/' | '\\' | ' ' | '\t' | '\n')
            )
        {
            self.next();
            out.push_str(&self.get("HOME"));
            // `~\bin` on Windows: keep the separator the unquoted `\` escape would drop.
            if self.peek() == Some('\\') {
                self.next();
                out.push('\\');
            }
        }
        while let Some(c) = self.peek() {
            if matches!(c, ' ' | '\t' | '\n' | ';') {
                break;
            }
            self.next();
            match c {
                '\'' => loop {
                    match self.next() {
                        None => return self.fail(start),
                        Some('\'') => break,
                        Some(c) => out.push(c),
                    }
                },
                '"' => loop {
                    match self.next() {
                        None => return self.fail(start),
                        Some('"') => break,
                        Some('\\') => match self.next() {
                            Some('\n') => {}
                            Some(c @ ('$' | '`' | '"' | '\\')) => out.push(c),
                            Some(c) => {
                                out.push('\\');
                                out.push(c);
                            }
                            None => return self.fail(start),
                        },
                        Some('$') => {
                            let value = self.expansion(start)?;
                            out.push_str(&value);
                        }
                        Some('`') => return self.fail(start),
                        Some(c) => out.push(c),
                    }
                },
                '\\' => match self.next() {
                    Some('\n') | None => {}
                    Some(c) => out.push(c),
                },
                '$' if self.peek() == Some('(') => {
                    self.next();
                    let value = self.heredoc(start)?;
                    out.push_str(&value);
                }
                '$' => {
                    let value = self.expansion(start)?;
                    out.push_str(&value);
                }
                '`' | '(' | ')' | '<' | '>' | '|' | '&' => return self.fail(start),
                c => out.push(c),
            }
        }
        Ok(out)
    }
}

/// The assignments in `text`, in order. `env` looks up variables the file does not set.
pub fn parse(
    text: &str,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<(String, String)>, String> {
    let mut parser = Parser {
        // Windows editors may save a byte-order mark first.
        chars: text
            .strip_prefix('\u{feff}')
            .unwrap_or(text)
            .replace("\r\n", "\n")
            .chars()
            .collect(),
        at: 0,
        line: 1,
        assigned: HashMap::new(),
        env,
    };
    let mut out = Vec::new();
    loop {
        while parser
            .peek()
            .is_some_and(|c| matches!(c, ' ' | '\t' | '\n' | ';'))
        {
            parser.next();
        }
        let Some(c) = parser.peek() else {
            break;
        };
        if c == '#' {
            parser.skip_comment();
            continue;
        }
        let start = parser.line;
        let mut name = parser.name();
        if name == "export" && parser.peek().is_some_and(|c| c == ' ' || c == '\t') {
            while parser.peek().is_some_and(|c| c == ' ' || c == '\t') {
                parser.next();
            }
            name = parser.name();
        }
        if name.is_empty() || parser.next() != Some('=') {
            return parser.fail(start);
        }
        let value = parser.value(start)?;
        while parser.peek().is_some_and(|c| c == ' ' || c == '\t') {
            parser.next();
        }
        match parser.peek() {
            None | Some('\n' | ';') => {}
            Some('#') => parser.skip_comment(),
            Some(_) => return parser.fail(start),
        }
        parser.assigned.insert(name.clone(), value.clone());
        out.push((name, value));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::parse;
    use std::collections::BTreeMap;

    fn env(name: &str) -> Option<String> {
        match name {
            "HOME" => Some("/home/me".to_owned()),
            "USER" => Some("me".to_owned()),
            _ => None,
        }
    }

    fn vars(text: &str) -> BTreeMap<String, String> {
        parse(text, &env).expect("parse").into_iter().collect()
    }

    #[test]
    fn reads_assignments_quotes_and_expansions() {
        let got = vars(concat!(
            "# comment\n",
            "A=plain   # trailing comment\n",
            "export B=\"$HOME/x ${USER} ${NONE:-dflt} \\$ \\\" q\"\n",
            "C='$HOME literal'\n",
            "D=~/bin\n",
            "E=\"multi\nline\"\n",
            "F=\"$A-$B\"\n",
            "G=\n",
            "H=\"\"; I=2\r\n",
            "J=${NONE:-$HOME/w}\nK=${NONE:-${USER}x}\n",
            "L=~\\bin\n",
            "M=${NONE:-C:\\w}\n",
        ));
        assert_eq!(got["J"], "/home/me/w");
        assert_eq!(got["K"], "mex");
        assert_eq!(got["L"], "/home/me\\bin");
        assert_eq!(got["M"], "C:\\w");
        assert_eq!(vars("\u{feff}A=1\n")["A"], "1");
        assert_eq!(got["A"], "plain");
        assert_eq!(got["B"], "/home/me/x me dflt $ \" q");
        assert_eq!(got["C"], "$HOME literal");
        assert_eq!(got["D"], "/home/me/bin");
        assert_eq!(got["E"], "multi\nline");
        assert_eq!(got["F"], format!("plain-{}", got["B"]));
        assert_eq!(got["G"], "");
        assert_eq!(got["H"], "");
        assert_eq!(got["I"], "2");
    }

    #[test]
    fn reads_heredoc_blocks() {
        let got = vars(concat!(
            "R=\"$HOME/r\"\n",
            "Q=$(cat <<'EOF'\n",
            "a|b|60|echo \"$R\" | grep x\n",
            "\n",
            "EOF\n",
            ")\n",
            "U=$(cat <<EOF\n",
            "x|$R|\\$y\n",
            "EOF\n",
            ")\n",
        ));
        assert_eq!(got["Q"], "a|b|60|echo \"$R\" | grep x");
        assert_eq!(got["U"], "x|/home/me/r|$y");
    }

    #[test]
    fn names_the_line_it_cannot_read() {
        for (text, line) in [
            ("A=1\nif true; then B=2; fi\n", 2),
            ("A=$(date)\n", 1),
            ("A=`date`\n", 1),
            ("A=1\n\nsource other.conf\n", 3),
            ("A=\"open\n", 1),
            ("A=x y\n", 1),
            ("Q=$(cat <<'EOF'\nno end\n", 1),
        ] {
            let err = parse(text, &env).expect_err(text);
            assert!(err.starts_with(&format!("{line}: ")), "{text:?}: {err}");
        }
    }

    /// Defaults that expand variables read the same as in bash.
    #[cfg(unix)]
    #[test]
    fn defaults_match_bash() {
        let text =
            "A=${NONE:-$HOME/w}\nB=${NONE:-${USER}x}\nC=${USER:-x}\nD=\"${NONE:-$USER y}\"\n";
        let ours = parse(text, &env).expect("parse");
        assert_eq!(ours.len(), 4);
        for (name, value) in ours {
            let out = std::process::Command::new("/bin/bash")
                .args(["-c", &format!("{text}printf '%s' \"${name}\"")])
                .env_clear()
                .env("HOME", "/home/me")
                .env("USER", "me")
                .output()
                .expect("bash");
            assert_eq!(String::from_utf8_lossy(&out.stdout), value, "{name}");
        }
    }

    /// Every bundled example reads the same as bash sources it.
    #[cfg(unix)]
    #[test]
    fn examples_match_bash() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("examples");
        let mut checked = 0;
        for entry in std::fs::read_dir(&dir).expect("examples") {
            let path = entry.expect("example").path();
            if path.extension().is_none_or(|ext| ext != "conf") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("read example");
            let ours = parse(&text, &env).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
            for (name, value) in ours {
                let out = std::process::Command::new("/bin/bash")
                    .args(["-c", r#"set -eu; . "$1"; printf '%s' "${!2}""#, "bash"])
                    .arg(&path)
                    .arg(&name)
                    .env_clear()
                    .env("HOME", "/home/me")
                    .env("USER", "me")
                    .output()
                    .expect("bash");
                assert!(out.status.success(), "{}", path.display());
                assert_eq!(
                    String::from_utf8_lossy(&out.stdout),
                    value,
                    "{} {name}",
                    path.display()
                );
                checked += 1;
            }
        }
        assert!(checked > 10, "checked {checked}");
    }
}
