+++
title = "Rust no_std Tutorial: From core to a Bare-Metal Binary"
date = 2026-12-15
description = "A practical Rust no_std tutorial: what core and alloc give you, the four pieces a bare-metal binary needs, embedded-hal drivers and libraries that work with and without std."
[taxonomies]
tags = ["Embedded", "Learning Rust", "Tooling"]
[extra]
author = "Bob Peters"
toc_not_generate = true
+++

`#![no_std]` is one line at the top of a crate, and it changes what the compiler lets you link against. It is how Rust runs on microcontrollers with 64 KB of RAM, in bootloaders and kernels, and even inside systemd, whose <a href="https://rust-trends.com/newsletter/systemd-opens-the-door-to-rust/" target="_blank">new Rust components are built as no_std code</a>. This tutorial walks through what you give up, what you keep, and the handful of pieces a bare-metal binary needs before it links.

<!-- more -->

Every code sample below was compiled for `thumbv7em-none-eabihf` (a Cortex-M4F or M7F with a floating-point unit) on Rust 1.99, against the current crates: `cortex-m-rt` 0.7, `panic-halt` 1.0, `heapless` 0.9 and `embedded-hal` 1.0.

## std is three layers

The standard library you use every day is really three crates stacked on top of each other:

- **`core`**: the language itself. Integers, slices, `Option`, `Result`, iterators, traits, formatting machinery, atomics. No allocation, no operating system.
- **`alloc`**: heap types. `Vec`, `String`, `Box`, `Rc`, `BTreeMap`. Needs a global allocator, but no operating system.
- **`std`**: everything that talks to an OS. Files, threads, sockets, `println!`, `HashMap` (its default hasher reads OS randomness), time.

`#![no_std]` removes the top layer. You keep `core` automatically, and you can opt back into `alloc` with `extern crate alloc;` if you provide an allocator. Most of what makes Rust pleasant, from pattern matching to iterator chains to the borrow checker, lives in `core`, so a no_std crate still reads like normal Rust.

## A no_std library

Start with a library, because that's where no_std is cheapest. A crate that only does computation can serve both the desktop and a microcontroller, and the pattern for that is a feature flag:

```rust
#![cfg_attr(not(feature = "std"), no_std)]

/// Mean of the readings, 0 for an empty slice.
pub fn average(readings: &[u16]) -> u16 {
    if readings.is_empty() {
        return 0;
    }
    let sum: u32 = readings.iter().map(|&r| u32::from(r)).sum();
    (sum / readings.len() as u32) as u16
}

/// Only exists when the `std` feature is on.
#[cfg(feature = "std")]
pub fn report(readings: &[u16]) -> String {
    format!("{} readings, mean {}", readings.len(), average(readings))
}
```

```toml
[features]
default = ["std"]
std = []
```

With the `std` feature on (the default), the crate is ordinary Rust and `cargo test` runs on your laptop. With `default-features = false`, it compiles without the standard library and `report` disappears.

One trap: `cargo check --no-default-features` on your laptop proves little, because a dependency can still pull in `std` and your host has one to link. Check against a target that has no `std` at all:

```sh
rustup target add thumbv7em-none-eabihf
cargo check --no-default-features --target thumbv7em-none-eabihf
```

Forget the `--no-default-features` and that command fails with `error[E0463]: can't find crate for std`, which is exactly the signal you want in CI.

## A bare-metal binary needs four things

A library only has to avoid `std`. A binary has to replace what `std` and the OS did for it. On a Cortex-M chip, that's four pieces.

**1. `#![no_main]`.** There is no OS to call `main`, so you tell the compiler not to expect the usual entry point.

**2. An entry point.** The `cortex-m-rt` crate provides the reset handler and the interrupt vector table, then calls the function you mark with `#[entry]`. It returns `!` because there is nothing to return to.

**3. A panic handler.** `std` normally decides what a panic does. Without it, exactly one crate in the binary must define a `#[panic_handler]`. The simplest option is `panic-halt`, which loops forever. In production you'd more likely reset the chip or log the message first.

**4. A memory layout.** The linker needs to know where flash and RAM live. You give it a `memory.x` file in the crate root with the addresses from your chip's datasheet:

```
MEMORY
{
  FLASH : ORIGIN = 0x08000000, LENGTH = 512K
  RAM   : ORIGIN = 0x20000000, LENGTH = 128K
}
```

and tell the linker to use the script `cortex-m-rt` generates around it, in `.cargo/config.toml`:

```toml
[build]
target = "thumbv7em-none-eabihf"

[target.thumbv7em-none-eabihf]
rustflags = ["-C", "link-arg=-Tlink.x"]
```

The addresses above fit a typical STM32F4. Use your own chip's numbers, and pick the target to match its core: `thumbv6m-none-eabi` for a Cortex-M0 or M0+ such as the RP2040, `thumbv7em-none-eabihf` for an M4F or M7F.

With that in place, `main.rs` looks like this:

```rust
#![no_std]
#![no_main]

use cortex_m_rt::entry;
use heapless::Vec;
use panic_halt as _;

#[entry]
fn main() -> ! {
    let mut readings: Vec<u16, 32> = Vec::new();
    let mut raw: u16 = 0;

    loop {
        raw = raw.wrapping_add(17); // stand-in for an ADC read
        if readings.push(raw).is_err() {
            // Buffer full: 32 samples, no heap involved.
            let avg = sensor::average(&readings);
            readings.clear();
            core::hint::black_box(avg);
        }
        cortex_m::asm::nop();
    }
}
```

`use panic_halt as _;` looks odd: the crate is linked only for its panic handler, so nothing from it is used by name. The library from the previous section comes in as `sensor = { path = "../sensor", default-features = false }`, and the same `average` that `cargo test` checked on the laptop now runs on the chip.

## Collections without a heap

`heapless::Vec<u16, 32>` is the other thing worth noticing. It stores up to 32 elements inline, with the capacity in the type, so its size is known at compile time and it can live on the stack or in a `static`. When it's full, `push` hands the value back as an `Err` instead of reallocating. `heapless` also has `String<N>`, maps and queues.

That makes running out of memory a value you handle at the call site. For firmware that must run for years, this is usually what you want. If you do need `Vec` and `Box`, the `embedded-alloc` crate gives you a global allocator over a block of RAM you reserve, and `extern crate alloc;` brings the heap types back.

## Drivers with embedded-hal

The binary above never touches a pin, because pins are chip-specific. That's where <a href="https://docs.rs/embedded-hal/1.0.0/embedded_hal/" target="_blank">`embedded-hal`</a> comes in. Version 1.0, released in January 2024, defines traits like `OutputPin`, `DelayNs`, `SpiBus` and `I2c`. Each chip's HAL crate implements them, and a driver written against the traits works on all of them:

```rust
use embedded_hal::delay::DelayNs;
use embedded_hal::digital::OutputPin;

pub struct Led<P, D> {
    pin: P,
    delay: D,
}

impl<P: OutputPin, D: DelayNs> Led<P, D> {
    pub fn new(pin: P, delay: D) -> Self {
        Self { pin, delay }
    }

    pub fn blink(&mut self, times: u8, ms: u32) -> Result<(), P::Error> {
        for _ in 0..times {
            self.pin.set_high()?;
            self.delay.delay_ms(ms);
            self.pin.set_low()?;
            self.delay.delay_ms(ms);
        }
        Ok(())
    }
}
```

Pin operations return a `Result` because a pin behind an I/O expander on I2C can fail. On a plain GPIO the error type is `Infallible`, and the compiler optimises the checks away. Edition 54 featured a good real-world example of this portability: <a href="https://rust-trends.com/newsletter/rust-in-action-embedded-systems-rewrites-and-a-surprise-giveaway/" target="_blank">an SD card driver that runs across microcontrollers</a> because it only depends on the traits.

## Flashing, logging and async

Three tools fill in the rest of the workflow:

- **<a href="https://probe.rs/" target="_blank">probe-rs</a>** flashes and debugs over a debug probe. Set it as the cargo runner and `cargo run` flashes the board.
- **<a href="https://defmt.ferrous-systems.com/" target="_blank">defmt</a>** is logging for devices with little flash: format strings stay on the host and the chip sends compact indices over the wire.
- **<a href="https://embassy.dev/" target="_blank">Embassy</a>** brings `async`/`await` to bare metal, with an executor that runs tasks without a heap and HALs for STM32, nRF and RP2040. Edition 34 linked <a href="https://rust-trends.com/newsletter/embedding-ai-with-rust-the-future-of-intelligent-systems/" target="_blank">Hanno Braun's guide to Embassy on the Raspberry Pi Pico</a>, a good next step once the blocking version above makes sense.

## Where to start

If you have a board on your desk, start with the four pieces above and a blinking LED. If you don't, start with your library code: put the `cfg_attr` line at the top of a crate that only computes, and run `cargo check --no-default-features --target thumbv7em-none-eabihf` in CI. You'll find out quickly which dependencies quietly assume an operating system, and your crate becomes usable by everyone writing firmware in Rust.
