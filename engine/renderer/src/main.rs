//! Headless native harness. Validate culling against the CPU and compare the
//! rendered pixels with culling disabled before measuring steady-state frames.
use oip_renderer::{Renderer, motion::Motion, open_device, scene::Upload, texture};
use std::{env, fs, io::BufWriter, path::Path, time::Instant};

const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
const FRAMES: usize = 64;

fn write_png(path: &str, pixels: &[u8], width: u32, height: u32) -> Result<(), String> {
    let file = fs::File::create(path).map_err(|e| e.to_string())?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(pixels).map_err(|e| e.to_string())?;
    writer.finish().map_err(|e| e.to_string())
}

fn summary(samples: &mut [f64]) -> String {
    if samples.is_empty() {
        return "null".into();
    }
    samples.sort_by(f64::total_cmp);
    let p95 = (samples.len() * 95).div_ceil(100) - 1;
    format!(
        r#"{{"mean":{:.4},"median":{:.4},"p95":{:.4}}}"#,
        samples.iter().sum::<f64>() / samples.len() as f64,
        samples[samples.len() / 2],
        samples[p95]
    )
}

async fn run() -> Result<(), String> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 5 && args.len() != 7 {
        return Err(
            "Usage: render-factory scene.oir frame.png width height copies [motion.oim last.png]"
                .into(),
        );
    }
    let number = |i: usize| args[i].parse::<u32>().map_err(|e| e.to_string());
    let (width, height, copies) = (number(2)?, number(3)?, number(4)?);
    if width == 0 || height == 0 || width > 8192 || height > 8192 {
        return Err("Invalid render dimensions".into());
    }
    if Path::new(&args[1]).extension().is_none_or(|s| s != "png") {
        return Err("Expected a PNG path".into());
    }
    let start = Instant::now();
    let bytes = fs::read(&args[0]).map_err(|e| e.to_string())?;
    let upload = Upload::parse(&bytes)?.tiled(copies)?;
    let camera = upload.scene.camera;
    let count = upload.scene.instances.len();
    let draws = upload.scene.draws.len();
    let instance = wgpu::Instance::default();
    let (adapter, device, queue) = open_device(&instance, None).await?;
    let info = adapter.get_info();
    eprintln!("Adapter {} ({:?})", info.name, info.backend);
    let target = texture(&device, FORMAT, width, height);
    let view = target.create_view(&Default::default());
    let mut renderer = Renderer::new(device, queue, FORMAT, upload, width, height).await?;
    drop(bytes);
    renderer.draw(&view, camera, true);
    let initial = renderer.stats().await?;
    let visible = renderer.check_counts(&initial.counts, true)?;
    let setup_ms = start.elapsed().as_secs_f64() * 1000.;
    let pixels = renderer.pixels(&target).await?;
    write_png(&args[1], &pixels, width, height)?;
    let mut delta = 0.;
    if copies == 1 {
        renderer.draw(&view, camera, false);
        let full_stats = renderer.stats().await?;
        renderer.check_counts(&full_stats.counts, false)?;
        let full = renderer.pixels(&target).await?;
        delta = full
            .iter()
            .zip(&pixels)
            .map(|(a, b)| a.abs_diff(*b) as f64)
            .sum::<f64>()
            / (width * height * 3) as f64;
        if delta > 0.5 {
            return Err(format!(
                "Culling changed the rendered pixels by {delta:.3} on average"
            ));
        }
    }
    for _ in 0..8 {
        renderer.draw(&view, camera, true);
    }
    renderer.stats().await?;
    let mut cpu_ms = [0.; FRAMES];
    let start = Instant::now();
    for time in &mut cpu_ms {
        let tick = Instant::now();
        renderer.draw(&view, camera, true);
        *time = tick.elapsed().as_secs_f64() * 1000.;
    }
    let mut stats = renderer.stats().await?;
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000. / FRAMES as f64;
    renderer.check_counts(&stats.counts, true)?;
    let cpu = summary(&mut cpu_ms);
    let gpu = summary(&mut stats.gpu_ms);
    let mut replay = "null".to_string();
    if args.len() == 7 {
        if copies != 1 || Path::new(&args[6]).extension().is_none_or(|s| s != "png") {
            return Err("Motion playback needs one copy and a PNG destination".into());
        }
        let bytes = fs::read(&args[5]).map_err(|e| e.to_string())?;
        let mut clip = Motion::parse(&bytes, renderer.scene())?;
        let times = clip.times();
        let mut cpu = Vec::with_capacity(times.len());
        let mut gpu = Vec::with_capacity(times.len());
        let start = Instant::now();
        for window in times.chunks(120) {
            for &time in window {
                let tick = Instant::now();
                clip.seek(&mut renderer, time)?;
                renderer.draw(&view, camera, true);
                cpu.push(tick.elapsed().as_secs_f64() * 1000.);
            }
            let stats = renderer.stats().await?;
            renderer.check_counts(&stats.counts, true)?;
            gpu.extend(stats.gpu_ms);
        }
        let elapsed = start.elapsed().as_secs_f64() * 1000. / times.len() as f64;
        let end = renderer.pixels(&target).await?;
        write_png(&args[6], &end, width, height)?;
        let final_state = renderer.scene().layout_key();
        clip.seek(&mut renderer, 0.)?;
        renderer.draw(&view, camera, true);
        let rewind = renderer.pixels(&target).await?;
        let error = rewind
            .iter()
            .zip(&pixels)
            .map(|(a, b)| a.abs_diff(*b) as f64)
            .sum::<f64>()
            / (width * height * 3) as f64;
        if error > 0.5 {
            return Err(format!("Rewinding changed the image by {error}"));
        }
        replay = format!(
            r#"{{"frames":{},"finalState":{final_state},"cpuSubmitMs":{},"gpuMs":{},"elapsedMs":{elapsed:.4},"rewindPixelDelta":{error:.4}}}"#,
            times.len(),
            summary(&mut cpu),
            summary(&mut gpu)
        );
    }
    println!(
        r#"{{"replay":{replay},"backend":"{:?}","copies":{copies},"instances":{count},"draws":{draws},"visible":{visible},"frames":{FRAMES},"setupMs":{setup_ms:.2},"cpuSubmitMs":{cpu},"gpuMs":{gpu},"elapsedMs":{elapsed_ms:.4},"cullingPixelDelta":{delta:.4}}}"#,
        info.backend
    );
    Ok(())
}

fn main() -> Result<(), String> {
    pollster::block_on(run())
}
