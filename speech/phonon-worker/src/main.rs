use std::error::Error;
use std::io::{self, Read, Write};
use std::path::PathBuf;

use ptts::checkpoint::{Checkpoint, ResolveOptions};
use ptts::preprocess::Lang;
use ptts::synth::{DeviceKind, Quant, SpeechOptions};

const MAX_TEXT: usize = 16_384;
const MAX_AUDIO: usize = 64 * 1024;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn frame(out: &mut impl Write, kind: u8, data: &[u8]) -> io::Result<()> {
    out.write_all(&[kind])?;
    out.write_all(&(data.len() as u32).to_be_bytes())?;
    out.write_all(data)?;
    out.flush()
}

fn read_text(input: &mut impl Read) -> Result<Option<(&'static str, String)>> {
    let mut kind = [0; 1];
    if input.read(&mut kind)? == 0 {
        return Ok(None);
    }
    let mut len = [0; 4];
    input.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    // The tag travels with each text frame, including after idle restarts.
    let delta = match kind[0] {
        b'0' => "0.0",
        b'1' => "-0.1",
        b'2' => "-0.2",
        b'3' => "-0.3",
        b'T' => "-0.4",
        _ => return Err("invalid request frame".into()),
    };
    if len == 0 || len > MAX_TEXT {
        return Err("invalid request frame".into());
    }
    let mut data = vec![0; len];
    input.read_exact(&mut data)?;
    let text = String::from_utf8(data)?;
    if text.trim().is_empty() {
        return Err("empty request".into());
    }
    Ok(Some((delta, text)))
}

fn pcm16(samples: &[f32]) -> Result<Vec<u8>> {
    let mut pcm = Vec::with_capacity(samples.len() * 2);
    for &sample in samples {
        if !sample.is_finite() {
            return Err("non-finite audio sample".into());
        }
        let value = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        pcm.extend_from_slice(&value.to_le_bytes());
    }
    Ok(pcm)
}

fn run() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let dir = PathBuf::from(args.next().ok_or("expected model directory")?);
    if !dir.is_absolute() || args.next().is_some() {
        return Err("expected one absolute model directory".into());
    }
    xn::set_num_threads(2);
    let checkpoint = Checkpoint::resolve(
        &dir,
        ResolveOptions {
            quant: Quant::Q80,
            weights: None,
        },
    )?;
    if checkpoint.tokenizer.is_none() {
        return Err("tokenizer missing".into());
    }
    let mut synth = checkpoint
        .builder(Lang::En)
        .device(DeviceKind::Cpu)
        .build()?;
    synth.add_voice_file("zoey", &dir.join("zoey.safetensors"))?;
    if synth.sample_rate() != 24_000 {
        return Err("unexpected sample rate".into());
    }
    let opts = SpeechOptions::default().voice("zoey");
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut input = stdin.lock();
    let mut out = stdout.lock();
    frame(&mut out, b'R', &[])?;
    let mut current_delta = "0.0";
    while let Some((delta, text)) = read_text(&mut input)? {
        if delta != current_delta {
            synth.set_conditions([("duration_delta".into(), delta.into())].into())?;
            current_delta = delta;
        }
        let stream = synth.stream_with(&text, &opts)?;
        for chunk in stream {
            let chunk = chunk?;
            for samples in chunk.chunks(MAX_AUDIO / 2) {
                if samples.is_empty() {
                    continue;
                }
                let pcm = pcm16(samples)?;
                frame(&mut out, b'A', &pcm)?;
            }
        }
        frame(&mut out, b'F', &[])?;
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("meter-tts: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_and_requests() {
        let mut bytes = Vec::new();
        frame(&mut bytes, b'T', b"hello").unwrap();
        let mut input = bytes.as_slice();
        assert_eq!(read_text(&mut input).unwrap(), Some(("-0.4", "hello".into())));
        assert!(read_text(&mut input).unwrap().is_none());
        for bad in [
            vec![b'X', 0, 0, 0, 1, b'a'],
            vec![b'T', 0, 0, 0, 0],
            vec![b'T', 0, 0, 0, 1, 0xff],
            vec![b'T', 0, 0],
            vec![b'T', 0, 0, 0, 2, b'a'],
            vec![b'T', 0, 1, 0, 0],
        ] {
            assert!(read_text(&mut bad.as_slice()).is_err());
        }
    }

    #[test]
    fn audio_is_finite_clipped_and_little_endian() {
        assert_eq!(
            pcm16(&[-2.0, 0.0, 1.0, 2.0]).unwrap(),
            [1, 128, 0, 0, 255, 127, 255, 127]
        );
        assert!(pcm16(&[f32::NAN]).is_err());
        assert!(pcm16(&[f32::INFINITY]).is_err());
    }
}
