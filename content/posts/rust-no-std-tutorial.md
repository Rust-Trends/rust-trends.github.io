+++
title = "Rust no_std Tutorial: Build a Bare-Metal Binary and Run It in Renode"
date = 2026-12-15
description = "A hands-on Rust no_std tutorial: write a library that works with and without std, build firmware for an STM32F4, then run and test it in the Renode simulator. No board needed."
[taxonomies]
tags = ["Embedded", "Learning Rust", "Tooling"]
[extra]
author = "Bob Peters"
toc_not_generate = true
+++

`#![no_std]` is one line at the top of a crate, and it changes what the compiler lets you link against. It is how Rust runs on microcontrollers with 64 KB of RAM, in bootloaders and kernels, and even inside systemd, whose <a href="https://rust-trends.com/newsletter/systemd-opens-the-door-to-rust/" target="_blank">new Rust components are built as no_std code</a>. In this tutorial you build a small firmware for an STM32F4 Discovery board, run it in a simulator, watch it print over a serial port and blink an LED, and finish with an automated test you could run in CI.

You don't need a board. <a href="https://renode.io/" target="_blank">Renode</a>, Antmicro's open-source simulator, emulates the whole microcontroller: CPU, timers, GPIO and UARTs. The same ELF file you'd flash onto real hardware runs in it unchanged.

<!-- more -->

Everything below was built and run on Rust 1.99 and Renode 1.17.1, against the current crates: `cortex-m-rt` 0.7, `panic-halt` 1.0, `heapless` 0.9, `embedded-hal` 1.0 and `stm32f4xx-hal` 0.23.

## std is three layers

The standard library you use every day is really three crates stacked on top of each other:

- **`core`**: the language itself. Integers, slices, `Option`, `Result`, iterators, traits, formatting machinery, atomics. No allocation, no operating system.
- **`alloc`**: heap types. `Vec`, `String`, `Box`, `Rc`, `BTreeMap`. Needs a global allocator, but no operating system.
- **`std`**: everything that talks to an OS. Files, threads, sockets, `println!`, `HashMap` (its default hasher reads OS randomness), time.

`#![no_std]` removes the top layer. You keep `core` automatically, and you can opt back into `alloc` with `extern crate alloc;` if you provide an allocator. Most of what makes Rust pleasant, from pattern matching to iterator chains to the borrow checker, lives in `core`, so a no_std crate still reads like normal Rust.

## Setup

You need the compiler target for the chip, and Renode itself:

```sh
rustup target add thumbv7em-none-eabihf
```

`thumbv7em-none-eabihf` covers Cortex-M4F and M7F cores with a floating-point unit, which includes the STM32F407 on the Discovery board. For Renode, download the package for your OS from the <a href="https://github.com/renode/renode/releases" target="_blank">releases page</a>: a `.dmg` for macOS (Apple Silicon included), a portable `.tar.gz` for Linux, a `.zip` or installer for Windows. Check that it runs with `renode --version`.

The project has two crates side by side, plus two Renode files we'll write later:

```
no-std-demo/
├── sensor/            # library, works with and without std
├── firmware/          # the bare-metal binary
├── stm32f4_demo.resc  # Renode script
└── demo.robot         # automated test
```

## A no_std library

Start with the library, because that's where no_std is cheapest. A crate that only does computation can serve both the desktop and a microcontroller, and the pattern for that is a feature flag. Run `cargo new --lib sensor`, then put this in `sensor/src/lib.rs`:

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

#[cfg(test)]
mod tests {
    #[test]
    fn mean() {
        assert_eq!(super::average(&[10, 20, 30]), 20);
        assert_eq!(super::average(&[]), 0);
    }
}
```

and add the feature to `sensor/Cargo.toml`:

```toml
[features]
default = ["std"]
std = []

[dependencies]
embedded-hal = "1.0"
```

(`embedded-hal` is for the LED driver we add further down.) With the `std` feature on, the crate is ordinary Rust and `cargo test` runs on your laptop. With `default-features = false`, it compiles without the standard library and `report` disappears.

One trap: `cargo check --no-default-features` on your laptop proves little, because a dependency can still pull in `std` and your host has one to link. Check against a target that has no `std` at all:

```sh
cargo check --no-default-features --target thumbv7em-none-eabihf
```

Forget the `--no-default-features` and that command fails with `error[E0463]: can't find crate for std`, which is exactly the signal you want in CI.

## A bare-metal binary needs four things

A library only has to avoid `std`. A binary has to replace what `std` and the OS did for it. On a Cortex-M chip, that's four pieces.

**1. `#![no_main]`.** There is no OS to call `main`, so you tell the compiler not to expect the usual entry point.

**2. An entry point.** The `cortex-m-rt` crate provides the reset handler and the interrupt vector table, then calls the function you mark with `#[entry]`. It returns `!` because there is nothing to return to.

**3. A panic handler.** `std` normally decides what a panic does. Without it, exactly one crate in the binary must define a `#[panic_handler]`. The simplest option is `panic-halt`, which loops forever. In production you'd more likely reset the chip or log the message first.

**4. A memory layout.** The linker needs to know where flash and RAM live. You give it a `memory.x` file in the crate root with the addresses from the chip's datasheet. For the STM32F407VG on the Discovery board, `firmware/memory.x` is:

```
MEMORY
{
  FLASH : ORIGIN = 0x08000000, LENGTH = 1024K
  RAM   : ORIGIN = 0x20000000, LENGTH = 128K
}
```

Then tell the linker to use the script `cortex-m-rt` generates around it, in `firmware/.cargo/config.toml`:

```toml
[build]
target = "thumbv7em-none-eabihf"

[target.thumbv7em-none-eabihf]
rustflags = ["-C", "link-arg=-Tlink.x"]
```

The F407 has 192 KB of SRAM in total, but only the 128 KB at `0x20000000` is one contiguous block, so that's what we give the linker. On another chip, use its numbers and pick the target to match its core: `thumbv6m-none-eabi` for a Cortex-M0 or M0+ such as the RP2040, `thumbv7em-none-eabihf` for an M4F or M7F.

## Drivers with embedded-hal

Before the firmware, one more piece of library code. Pins are chip-specific, so a driver that toggles one would normally be tied to a single chip. <a href="https://docs.rs/embedded-hal/1.0.0/embedded_hal/" target="_blank">`embedded-hal`</a> fixes that. Version 1.0, released in January 2024, defines traits like `OutputPin`, `DelayNs`, `SpiBus` and `I2c`. Each chip's HAL crate implements them, and a driver written against the traits works on all of them. Add this to `sensor/src/lib.rs`:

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

## The firmware

Run `cargo new firmware` and set its dependencies in `firmware/Cargo.toml`:

```toml
[dependencies]
cortex-m = "0.7"
cortex-m-rt = "0.7"
panic-halt = "1.0"
heapless = "0.9"
embedded-hal = "1.0"
stm32f4xx-hal = { version = "0.23", features = ["stm32f407"] }
sensor = { path = "../sensor", default-features = false }

[profile.release]
opt-level = "s"
debug = true
```

`stm32f4xx-hal` is the chip's HAL: it implements the `embedded-hal` traits for the STM32F4's pins, timers and UARTs. The library comes in with `default-features = false`, so the same `average` that `cargo test` checked on your laptop is compiled without `std`. `debug = true` only adds debug info to the ELF file; it doesn't make the code on the chip any bigger.

`firmware/src/main.rs` reads fake sensor values, averages them in batches of 32, prints each result on the serial port and blinks the green LED:

```rust
#![no_std]
#![no_main]

use core::fmt::Write;

use cortex_m_rt::entry;
use heapless::Vec;
use panic_halt as _;
use sensor::Led;
use stm32f4xx_hal::{pac, prelude::*, rcc::Config, timer::Timer};

#[entry]
fn main() -> ! {
    let dp = pac::Peripherals::take().unwrap();
    let cp = cortex_m::Peripherals::take().unwrap();

    // 16 MHz internal oscillator, no PLL: the simplest clock setup there is.
    let mut rcc = dp.RCC.freeze(Config::hsi());

    // USART2 TX on PA2, the UART we watch in Renode.
    let gpioa = dp.GPIOA.split(&mut rcc);
    let mut tx = dp.USART2.tx(gpioa.pa2, 115_200.bps(), &mut rcc).unwrap();

    // The green user LED on PD12, driven through the embedded-hal driver.
    let gpiod = dp.GPIOD.split(&mut rcc);
    // SysTick counts the 16 MHz core clock.
    let delay = Timer::syst(cp.SYST, &rcc.clocks).delay();
    let mut led = Led::new(gpiod.pd12.into_push_pull_output(), delay);

    writeln!(tx, "no_std demo booted\r").unwrap();

    let mut readings: Vec<u16, 32> = Vec::new();
    let mut raw: u16 = 0;
    let mut batch: u32 = 0;

    loop {
        raw = (raw + 17) % 4096; // stand-in for a 12-bit ADC read
        if let Err(raw) = readings.push(raw) {
            // Full: 32 samples on the stack, no heap. Report them, then
            // start the next batch with the reading that didn't fit.
            batch += 1;
            let avg = sensor::average(&readings);
            writeln!(tx, "batch {batch}: mean of {} readings = {avg}\r", readings.len()).unwrap();
            readings.clear();
            readings.push(raw).ok();
            led.blink(1, 250).unwrap();
        }
    }
}
```

A few things worth pointing out:

- `use panic_halt as _;` looks odd: the crate is linked only for its panic handler, so nothing from it is used by name.
- `pac::Peripherals::take()` hands out the chip's peripherals exactly once. A second call returns `None`, so two parts of your program can't both think they own USART2.
- `writeln!` works without `std` because the formatting machinery lives in `core`. The serial port implements `core::fmt::Write`, so you get the same `{}` formatting as `println!`. The `\r` is there because serial terminals expect `\r\n` line endings.
- `Led::new` takes the HAL's pin and delay types, and the driver never learns it is running on an STM32.

Build it with `cargo build --release` in `firmware/`. The result is an ELF file at `target/thumbv7em-none-eabihf/release/firmware`.

### Collections without a heap

`heapless::Vec<u16, 32>` stores up to 32 elements inline, with the capacity in the type, so its size is known at compile time and it can live on the stack or in a `static`. When it's full, `push` hands the value back as an `Err` instead of reallocating, which is how the loop above keeps that reading for the next batch. `heapless` also has `String<N>`, maps and queues.

That makes running out of memory a value you handle at the call site. For firmware that must run for years, this is usually what you want. If you do need `Vec` and `Box`, the `embedded-alloc` crate gives you a global allocator over a block of RAM you reserve, and `extern crate alloc;` brings the heap types back.

## Run it in Renode

Renode builds a machine from a platform description and runs commands from a script. Its STM32F4 Discovery description already wires the green LED to PD12, so a short script is enough. Save it as `stm32f4_demo.resc`, next to the two crates:

```
:name: Rust no_std demo
:description: Runs the Rust firmware on a simulated STM32F4 Discovery board

mach create "discovery"
machine LoadPlatformDescription @platforms/boards/stm32f4_discovery-kit.repl

# Our firmware runs on the 16 MHz internal oscillator. Tell Renode, whose
# STM32F4 model assumes 72 MHz for SysTick and 125 MIPS for the core.
sysbus.nvic Frequency 16000000
cpu PerformanceInMips 16

$bin?=@firmware/target/thumbv7em-none-eabihf/release/firmware
sysbus LoadELF $bin

showAnalyzer sysbus.usart2
```

Run `renode stm32f4_demo.resc` from the project folder and type `start` in the Monitor window. `showAnalyzer` opens a terminal window on USART2, and the firmware's output appears there. Without the GUI, the UART output goes to the log instead, with the simulated time next to each line:

```sh
renode --console --disable-gui stm32f4_demo.resc
(discovery) start
```

```
usart2: [host: 78.54ms (+78.54ms)|virt: 0s (+0s)] no_std demo booted
usart2: [host:  80.02ms (+1.49ms)|virt: 0.1ms (+0.1ms)] batch 1: mean of 32 readings = 280
usart2: [host:     1.31s (+1.23s)|virt:   0.5s (+0.5s)] batch 2: mean of 32 readings = 824
usart2: [host:     2.19s (+0.88s)|virt:     1s (+0.5s)] batch 3: mean of 32 readings = 1368
```

`virt` is the time inside the simulation: exactly 0.5 s per batch, which is one blink of 250 ms on and 250 ms off. You can also ask the LED directly from the Monitor: `sysbus.gpioPortD.UserLED State` answers `True` or `False`.

**The two clock lines matter.** A simulator is only as accurate as its model of the chip, and here the model and the firmware disagree out of the box. Renode's STM32F4 description clocks SysTick at 72 MHz, while our firmware runs at 16 MHz. My first build also used the HAL's default `SYST.delay()`, which counts the core clock divided by 8, a divider Renode's model didn't apply. The delay ran 36 times too fast (72 MHz against 2 MHz), and 3 simulated seconds printed over 200 batches. Hence `Timer::syst` in the firmware, which counts the full core clock, and the SysTick line in the script that sets it to 16 MHz. `PerformanceInMips 16` makes the simulated core roughly 16 MHz as well. The busy-wait delay then costs Renode a realistic number of instructions, and the simulation runs about five times faster in wall-clock time. If your output looks right but your timing doesn't, check the clocks first.

## Test it without a board

Watching a log is fine once. Renode also ships Robot Framework keywords that read the UART and watch GPIO pins, so the same check becomes a test. Save this as `demo.robot`:

```
*** Variables ***
${UART}    sysbus.usart2
${LED}     sysbus.gpioPortD.UserLED

*** Test Cases ***
Firmware Boots And Averages
    Execute Command    $bin=@${CURDIR}/firmware/target/thumbv7em-none-eabihf/release/firmware
    Execute Command    include @${CURDIR}/stm32f4_demo.resc
    Create Terminal Tester    ${UART}

    Wait For Line On Uart    no_std demo booted
    Wait For Line On Uart    batch 1: mean of 32 readings = 280
    Wait For Line On Uart    batch 2: mean of 32 readings = 824

LED Blinks Every 250 ms
    Execute Command    $bin=@${CURDIR}/firmware/target/thumbv7em-none-eabihf/release/firmware
    Execute Command    include @${CURDIR}/stm32f4_demo.resc
    Create LED Tester    ${LED}

    Assert LED Is Blinking    testDuration=2    onDuration=0.25    offDuration=0.25    tolerance=0.05
```

`renode-test` sits next to the `renode` binary and needs a few Python packages first. Install them from the `tests/requirements.txt` that ships with Renode, ideally in a virtualenv, then run the test:

```sh
pip install -r <renode-dir>/tests/requirements.txt
renode-test demo.robot
```

```
+++++ Finished test 'demo.Firmware Boots And Averages' in 2.19 seconds with status OK
+++++ Finished test 'demo.LED Blinks Every 250 ms' in 3.59 seconds with status OK
Tests finished successfully :)
```

Each test starts a fresh machine, and the assertions run on simulated time, so a busy CI runner doesn't make them flaky. Break something on purpose to see them work: change the expected mean to 281, or the blink to 500 ms, and the tests fail. Antmicro publishes <a href="https://github.com/antmicro/renode-test-action" target="_blank">a GitHub Action</a> that runs `.robot` files like this one in CI.

## From simulator to board

The ELF that ran in Renode is the same file you flash onto a real STM32F4 Discovery. Three tools fill in the rest of the workflow:

- **<a href="https://probe.rs/" target="_blank">probe-rs</a>** flashes and debugs over a debug probe; the Discovery board has one built in. Set it as the cargo runner and `cargo run` flashes the board.
- **<a href="https://defmt.ferrous-systems.com/" target="_blank">defmt</a>** is logging for devices with little flash: format strings stay on the host and the chip sends compact indices over the wire.
- **<a href="https://embassy.dev/" target="_blank">Embassy</a>** brings `async`/`await` to bare metal, with an executor that runs tasks without a heap and HALs for STM32, nRF and RP2040. Edition 34 linked <a href="https://rust-trends.com/newsletter/embedding-ai-with-rust-the-future-of-intelligent-systems/" target="_blank">Hanno Braun's guide to Embassy on the Raspberry Pi Pico</a>, a good next step once the blocking version above makes sense.

## Where to start

Build the demo and get it running in Renode. Then change one thing at a time: a second LED, a different batch size, a deliberate panic to see what `panic-halt` does. Each change takes seconds to try, with no board to flash. When you move to real hardware, keep the `.robot` file: it goes on testing your firmware on every commit, and no board has to be plugged in for that.
