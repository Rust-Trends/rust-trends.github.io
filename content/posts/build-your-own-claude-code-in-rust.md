+++
title = "Building Claude Code in Rust: What 13 Stages Taught Me About Agents"
date = "2026-12-25"
slug = "build-your-own-claude-code-in-rust"
description = "I built a coding agent in Rust with the CodeCrafters challenge. Serde, async traits, process groups, tracing, and why a green test can lie."
[taxonomies]
tags = ["AI-Assisted Coding", "Learning Rust"]
[extra]
author = "Bob Peters"
toc_not_generate = true
+++

<!-- TODO Bob: set the publish date above, and check while logged in that the challenge is still in beta (free). -->

Building is still the best way to learn how things work. Are you also curious on how the coding agent of Claude Code works? The loop that calls the model and runs tools could be small enough to fit on the screen. The things surrounding it is where the effort goes.

The last few weeks I worked through the CodeCrafters "Build your own Claude Code" challenge in Rust, with Claude Code itself as my coach. The challenge has **18 stages**: 6 base stages (talk to an LLM, tools, the agent loop, Write, Bash), a 7-stage Skills extension, and a 5-stage Language Server Protocol extension. I finished the first 13.

It is not a step by step tutorial, but more the Rust patterns that fitted well with this challenge, the bugs I hit, and the numbers I measured along the way, from a real agent talking to `anthropic/claude-haiku-4.5` through <a href="https://openrouter.ai/" target="_blank">OpenRouter</a>.

# A project that fits in a holiday break

My 13 stages landed on **six commit days**. That makes this a good project for a quiet week. If you want to build along, this is how the work split up for me:

| Session | Stages | What you build | What to watch for |
|---|---|---|---|
| 1 | 1 | Talk to the LLM | Which response fields to type strictly |
| 2 | 2-3 | The Read tool, plus tracing | Where the time really goes |
| 3 | 4-6 | The agent loop, Write and Bash | Processes that outlive their timeout |
| 4 | 7-9 | Skills: advertise, invoke, pass arguments | Tests that pass by accident |
| 5 | 10 | Stacked skills | Where skill names end and arguments begin |
| 6 | 11-13 | Bundled scripts, the Skill tool, subagents | Prompt text that changes behavior |

Session 3 is the heavy one. Session 5 is a short one, so it is a good day to catch up.

CodeCrafters makes new challenges free while they are in beta, you can check the challenge page for the current status. If you go for the paid challenges, you can get **40% off**. <a href="https://app.codecrafters.io/join?via=Rust-Trends" target="_blank">Join CodeCrafters through our referral link</a>. The earned commission helps me run Rust Trends, Thanks for that!

Let's dive in.

# The protocol is a type

An LLM API is a JSON protocol with opinions. The fastest way to understand it is to model it with Serde and let the compiler argue with you.

The message and history maps cleanly onto an internally tagged enum:

```rust
#[derive(Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "lowercase")]
enum Message {
    System { content: String },
    User { content: String },
    Assistant(AssistantMessage),
    Tool { tool_call_id: String, content: String },
}
```

That enum started with one variant and grew per stage. It evolved into a type level changelog of the protocol.

Writing it out shows the strength of it:

```rust
{"role": "user", "content": "hi"}                          → Message::User
{"role": "tool", "tool_call_id": "abc", "content": "ok"}   → Message::Tool
```

I wrote probe tests against the response struct to determine how strict it should be. The rule that came out is **Serde derive is lenient about what is there, strict about what it is.** 

Three surprises:

1. Double-encoded arguments. arguments is a string that contains JSON, so you parse twice: first the response, then that string into the specific tool's struct (say, ReadFileArgs { file_path: String }). The model writes that string, so it can be malformed. Handle that error rather than unwrapping.
2. Round-tripping. The API is stateless, so you resend the history on every turn, including the assistant's tool calls. Serde silently ignores fields that your struct does not have. I had left out `"type": "function"` on tool calls, because I never used it. But the API requires that field when you send the call back, and Serde can only write what the struct holds. The fix is an enum with one variant: `default` fills it in when it is missing, and it is always serialized:
```rust
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ToolType { #[default] Function }

// inside the ToolCall struct
#[serde(rename = "type", default)]
kind: ToolType,
```
3. Compatibility gaps. The library expected the error code to be a string, but OpenRouter sent 401 as a number. Parsing the error failed, which hid the real problem (a bad API key). {:#} `anyhow` printed the underlying causes, which revealed it.

**Learning points:**

- Model the wire format as enums and let variants grow with the protocol.
- Decide strictness per field: typed and required for what you act on, ignored for the rest.
- Use `{:#}` on anyhow errors in logs and tests; `.to_string()` hides the root cause.
- Capture a real response early and paste it into a test as a golden fixture.

# Tools: a trait for the shape, an enum for the set

Each tool is an arguments struct. The tool definition the model sees is a JSON schema. I generated it with <a href="https://crates.io/crates/schemars" target="_blank">schemars</a> from the same struct serde parses into, so the schema and the parser cannot drift.

A side effect: **doc comments become the prompt.** The `///` line on the struct is the tool description the model reads.

Dispatch went through a closed enum, not `Vec<Box<dyn Tool>>`. A `dyn Tool` picks the right method at runtime through a table of function pointers (a vtable), so everything in the trait must fit in that table. Three things in mine do not: an associated `const NAME: &'static str` (a value, not a method), a `definition()` without a `self` parameter (no object to look up the table with), and later an `async fn run` (each tool returns its own future type, with its own size). Rust calls such a trait not dyn-compatible. That is fine here, because the set of tools is known at compile time. Associated consts even work as match patterns, so the wire name lives in exactly one place:

```rust
match name {
    ReadArgs::NAME => Self::Read(parse_arguments(arguments)?),
    BashArgs::NAME => Self::Bash(parse_arguments(arguments)?),
    other => bail!("unknown tool {other:?}"),
}
```

That choice paid off twice. When tools became async, the enum needed no boxing and no `async-trait` crate. And when one tool later needed access to the model itself (more on that below), I split the trait by capability instead of threading a context through every tool.

Tools are not free, though. Every definition is sent on every request. I measured roughly **58 to 94 prompt tokens per tool**, and the baseline for three tools was about **740 tokens before the user typed anything**. About 500 of those are a tool-use system prompt the provider injects on its own. Anthropic documents it at <a href="https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview" target="_blank">496 tokens for Claude Haiku 4.5</a>. For "what is 3+6", most of the input is preamble you never wrote.

**Learning points:**

- Generate tool schemas from the argument structs; doc comments are the descriptions the model reads.
- A closed set of tools wants an enum and static dispatch; `dyn` is for plugins.
- Parse all arguments before running anything, so a bad call has no side effects.
- Every advertised tool costs tokens on every turn. Only advertise what the request can use.

# The loop is small; its economics are not

The agent loop itself is short: send history, run any tool calls, append results, repeat until the model answers in text. A few rules made it robust:

- **Branch on the tool calls, not on `finish_reason`.** The calls are what you must answer.
- **Tool errors are data.** A failed Read goes back to the model as `Error: ...`, and the model tries another path. A crashed agent cannot do that.
- **Always bound the loop.** An unbounded agent loop is an unbounded spending loop.

For tests, I put the model behind a trait with `async fn complete(...)`. Async functions in traits are stable since Rust 1.75, so no crate and no boxing. A `FakeModel` replies by turn number and records every conversation it receives as wire JSON. The loop tests run in milliseconds, without a network or an API key.

Then the numbers. Every turn resends the whole history, so prompt tokens per turn grow linearly and total cost grows quadratically. A typical 3-turn task looked like this. I measured it when the agent only had the Read tool, so it starts at 594 tokens instead of the 740 above:

| Turn | Messages sent | Prompt tokens  this call | Added | Latency | Running total|
|---|---|---|---|---|---|
| 1 | 1 | 594 | |883 ms | 594 |
| 2 | 3 | 696 | +102 |1.24 s | 1290 |
| 3 | 5 | 794 | +98 |905 ms | 2084 |

**3 turns cost 3.5x the prompt tokens of 1 turn (2,084 / 594).** That still looks almost linear, because the fixed 594 tokens dominate a short run. But at the same growth of about 100 tokens per turn, 20 turns would cost about 31,000 prompt tokens, or 52x. That is why real agents summarize old history (compacting) and why providers offer prompt caching, a discount on input they have already seen.

And where does the time go? With `tracing` spans I could split CPU time from waiting time. **The Rust code accounted for 0.1 to 0.5% of wall time.** The rest was network. The same 3-turn run usually took about 3 s, but ranged from **2.4 s to 11.4 s** across samples. Rust's advantage in an agent is correctness, not speed. Fewer turns and fewer tokens beat faster code.

**Takeaways:**

- Put the LLM behind an `async fn` trait and test the loop with a scripted fake.
- Return tool failures to the model instead of aborting.
- History resend makes cost quadratic in turns. Turns are the unit to optimize.
- Budget timeouts on the latency tail; one run can take 4x the median.

# Bash: where the bugs were

The Bash tool is `sh -c` with a timeout. My first version used `tokio::process` with `kill_on_drop(true)` and `tokio::time::timeout`. It passed every test I had written. Then I wrote a probe: `sleep 7 & wait`, with a 200 ms timeout, followed by `pgrep sleep`.

**The `sleep` was still running.** `kill_on_drop` kills the direct child, `sh`. Grandchildren are reparented to init and live on. A dev server started by the model keeps running after the agent has moved on.

The fix is a process group. Spawn the child as the leader of a new group, and on timeout kill the whole group:

```rust
let child = Command::new("sh")
    .arg("-c")
    .arg(command)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .process_group(0) // new group, its id is the pid of `sh`
    .kill_on_drop(true)
    .spawn()?;
let pgid = child.id(); // save it now, wait_with_output() consumes `child`

// on timeout:
if let Some(pgid) = pgid {
    // SAFETY: killpg only sends a signal, to a group we created.
    unsafe { libc::killpg(pgid as libc::pid_t, libc::SIGKILL) };
}
```

The same root cause hid a second trap. `sleep 100 & echo started` returns immediately in a terminal. In the agent it hung for the full timeout: the background process inherited stdout, and reading output waits for EOF on the pipe. The process group kill does not make this return faster: the agent still waits for the timeout, and the model gets an error instead of `started`. But it does clean up, so nothing is left running. `Stdio::null()` on stdin prevents a third trap: `cat` or any y/n prompt would otherwise block until the timeout.

One more observation from the real tester run. Asked to "remove the old readme", the model ran `rm README_old.md` without hesitation. My agent executes whatever the model emits. That is why Claude Code asks for permission: **the tool loop is a page of code, while the permission model is the actual product.**

**Takeaways:**

- `kill_on_drop` kills the child, not its children. Use `process_group(0)` and `killpg` on Unix.
- Background processes keep pipes open; a timeout must kill the group, not just the shell.
- Give child processes `Stdio::null()` for stdin, or interactive commands hang.
- Write probe tests for the failure you fear, not just the behavior you want.

# Telemetry that paid for itself

I added `tracing` before the agent loop existed, and it repaid that several times. Spans nest: `agent_run > turn > llm_call / tool`, with tokens and cost recorded after the response arrives using `field::Empty` and `span.record`. `FmtSpan::CLOSE` prints busy versus idle time per span for free.

Two footguns:

- **`span.enter()` across an `.await` is wrong.** My first draft did exactly that in async `main`. On a multi-threaded runtime the span leaks into other tasks on that thread. Use `#[instrument]` on the `async fn`, or `.instrument(span)` on the future.
- **`#[instrument]` records every argument by default.** That included my API key via `Debug`, so telemetry can leak secrets. Use `skip_all` and opt in to fields.

It paid off later. A tool span with a cheap `output_bytes` field let me reconstruct a failing run without logging any tool output (more on that next). And a metric that looked wrong, `tool_us=682987` for a run with one tiny tool call, exposed a double-counting bug I would never have found by reading code.

**Takeaways:**

- Add tracing before the loop; the first run of the loop then explains itself.
- Never hold `span.enter()` across `.await`; use `#[instrument]` or `.instrument()`.
- Use `skip_all` and record sizes and timings at info, payloads only at debug or trace.
- Treat odd-looking metrics as bug reports.

# Skills: when a green test lies

The Skills extension adds `.claude/skills/<name>/SKILL.md` files with a YAML frontmatter (`name`, `description`) and instructions. The agent advertises them, the user can invoke one with `/name args`, and the model can pick one on its own.

The most valuable lesson of the whole challenge came here: **three stages passed before I wrote any code for them.** Two of them are worth a closer look.

The first time, the agent knew nothing about skills. The model used Bash to list `.claude/skills`, read all four files, and answered correctly. Green test. The trace showed 3 turns, 5 tool calls, 3.4 s and $0.0047. After building it properly, with names and descriptions in a system message (about 150 extra tokens), the same question took **1 turn, 0 tool calls, 0.65 s and $0.00092: about 5x cheaper and 5x faster.**

The second time, a skill said "Run `scripts/checksum.sh`", a path relative to the skill folder. The agent runs from the project root. The test passed again, in 4 turns. I had not logged the outputs themselves, but the `output_bytes` on each tool span were enough to infer the story: 65 bytes (a "No such file or directory" error), 44 bytes (the path of the script, found with `find`), 9 bytes (the answer). The model was searching for the script. Telling it the skill's base directory brought it to 2 turns and **57% lower cost**.

Then a side effect: with that directory header on every skill, skills without any bundled files suddenly cost 2 to 3 times more. The small model read the header as an invitation to go exploring. Adding it only when the skill folder has extra files fixed that. Every line of prompt text can change what the model does, so measure turns and cost per stage, not just pass or fail.

Some Rust from this part:

- **Deterministic string work belongs in code, not in the model.** Before I implemented `$ARGUMENTS` substitution, the model did it itself and swapped the argument order. In code it is a single-pass scanner, not chained `.replace()` calls. Chained replaces re-expand placeholders that came from the user's input: `$0 $1` with arguments `$1 two` becomes `two two`. User input must never be read as template.
- **`split_inclusive('\n')` instead of `lines()`** when you need byte offsets. `lines()` drops line endings, so the lengths no longer add up to where the body starts.
- **I wrote a 30-line frontmatter parser instead of pulling in YAML.** <a href="https://crates.io/crates/serde_yaml" target="_blank">serde_yaml</a> is now `0.9.34+deprecated` and its repository is archived. For two flat keys, a small parser with documented limits was the better trade.
- **A subagent is just recursion.** Skills marked `context: fork` run in a fresh conversation. That makes the call graph `agent_loop -> tool -> agent_loop`. The compiler turns an `async fn` into a struct that stores every future it awaits. A function that awaits itself would have to store a copy of itself, so its size would be infinite. `Box::pin(...)` puts the inner future on the heap and leaves only a pointer, and since <a href="https://blog.rust-lang.org/2024/03/21/Rust-1.77.0/" target="_blank">Rust 1.77</a> doing that at the recursive call is enough. The subagent does not get the Skill tool, so forks cannot nest.
- **Split traits by capability.** Only the Skill tool needs the model. Instead of passing a context to every tool, `ToolSchema` holds the name and schema, and `Tool: ToolSchema` adds a stateless `run`. The Skill tool implements only `ToolSchema`. The types now document which tool can call back into the agent.

Tracing showed the subagent's isolation with no extra code: `tool{name=Skill}:subagent{skill=quartz}:turn{n=1}:llm_call{messages=1}`. One message in, no parent conversation.

**Takeaways:**

- A passing test with an agent can mean the model worked around a missing feature. Check turns and tool calls, not just the answer.
- Context up front beats discovery: the right 150 tokens saved 5x in cost.
- Keep exact transformations (argument substitution, paths) in code where they are testable.
- Recursive async is fine in modern Rust, but the compiler does not stop endless recursion. Limit it yourself, for example by not giving a subagent the Skill tool.

# How CodeCrafters fits in

The tester made this challenge work for me. `codecrafters test` runs the current stage against your uncommitted code. `codecrafters test --previous` runs every stage in order, which became my regression suite for every refactor. And because the tester calls a real model with its own key, running it before writing any code showed me the exact prompt, the fixture files and the real API payload. That is cheaper than guessing from a spec.

The full suite of 13 stages costs about **$0.03** in model usage per run on Haiku 4.5, cheap enough to run after every change.

The honest caveat: the tests check outcomes, and a capable model can reach an outcome by a path you did not intend. That happened three times in 13 stages. The tester is a great probe; your traces are what tell you whether you actually built the thing.

The <a href="https://app.codecrafters.io/courses/claude-code/overview" target="_blank">Build your own Claude Code challenge</a> supports Rust and other languages. The five Language Server Protocol stages are what I have left, and they are my own project for this break. Don't forget to use the <a href="https://app.codecrafters.io/join?via=Rust-Trends" target="_blank">referral link</a> for 40% off.

**Takeaways:**

- Run the tester before you write code; failure output is the best spec.
- Use `--previous` as a regression suite when refactoring.
- Pair tests with per-turn traces to catch passes by accident.
- Building the agent yourself is the fastest way to understand what tools like Claude Code actually do.

---

{{<include_md path="snippets/newsletter_call_to_action.md" />}}
