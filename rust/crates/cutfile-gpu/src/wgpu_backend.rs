//! Optional `wgpu` GPU compute backend for Cutfile (`.cut`).
//!
//! Enabled via `--features gpu`. Executes the exact same WGSL shaders
//! (`composite.wgsl`, `color_convert.wgsl`, `procedural_card.wgsl`) on Metal,
//! Vulkan, DX12, or WebGPU hardware and produces output matching the CPU
//! reference evaluator in `cutfile_gpu`.

use std::borrow::Cow;
use std::fmt;

use wgpu::util::DeviceExt;

use crate::{
    ColorConvertParams, CompositeParams, Lut3d, CutfileFrameUniforms, RgbaFrame,
    COLOR_CONVERT_WGSL, COMPOSITE_WGSL, PROCEDURAL_CARD_WGSL,
};

#[derive(Debug)]
pub enum GpuError {
    NoAdapter,
    RequestDevice(String),
    DimensionMismatch {
        base: (u32, u32),
        over: (u32, u32),
    },
    EmptyFrame,
    BufferMap(String),
}

impl fmt::Display for GpuError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GpuError::NoAdapter => write!(f, "no compatible wgpu GPU adapter found"),
            GpuError::RequestDevice(e) => write!(f, "failed to create wgpu device: {e}"),
            GpuError::DimensionMismatch { base, over } => write!(
                f,
                "frame dimension mismatch: base={}x{}, over={}x{}",
                base.0, base.1, over.0, over.1
            ),
            GpuError::EmptyFrame => write!(f, "cannot dispatch GPU shader on 0-pixel frame"),
            GpuError::BufferMap(e) => write!(f, "failed to map GPU readback buffer: {e}"),
        }
    }
}

impl std::error::Error for GpuError {}

/// Initialized cross-platform `wgpu` device, queue, and precompiled Cutfile compute pipelines.
pub struct GpuContext {
    adapter_info: wgpu::AdapterInfo,
    device: wgpu::Device,
    queue: wgpu::Queue,
    composite_rgba8_pipeline: wgpu::ComputePipeline,
    color_convert_rgba8_pipeline: wgpu::ComputePipeline,
    procedural_card_rgba8_pipeline: wgpu::ComputePipeline,
}

impl GpuContext {
    /// Synchronously initialize a headless `wgpu` compute context (Metal / Vulkan / DX12).
    pub fn new() -> Result<Self, GpuError> {
        pollster::block_on(Self::new_async())
    }

    /// Asynchronously initialize a headless `wgpu` compute context.
    pub async fn new_async() -> Result<Self, GpuError> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::default());
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                compatible_surface: None,
                force_fallback_adapter: false,
            })
            .await
            .ok_or(GpuError::NoAdapter)?;

        let adapter_info = adapter.get_info();
        let (device, queue) = adapter
            .request_device(
                &wgpu::DeviceDescriptor {
                    label: Some("cutfile-gpu-device"),
                    required_features: wgpu::Features::empty(),
                    required_limits: wgpu::Limits::default(),
                    memory_hints: wgpu::MemoryHints::Performance,
                },
                None,
            )
            .await
            .map_err(|e| GpuError::RequestDevice(e.to_string()))?;

        let composite_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("cutfile-composite-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(COMPOSITE_WGSL)),
        });
        let color_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("cutfile-color-convert-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(COLOR_CONVERT_WGSL)),
        });
        let procedural_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("cutfile-procedural-card-wgsl"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(PROCEDURAL_CARD_WGSL)),
        });

        let composite_rgba8_pipeline =
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("cutfile-composite-over-rgba8"),
                layout: None,
                module: &composite_module,
                entry_point: Some("composite_over_rgba8"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            });

        let color_convert_rgba8_pipeline =
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("cutfile-slog3-to-rec709-rgba8"),
                layout: None,
                module: &color_module,
                entry_point: Some("slog3_to_rec709_rgba8"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            });

        let procedural_card_rgba8_pipeline =
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("cutfile-procedural-card-rgba8"),
                layout: None,
                module: &procedural_module,
                entry_point: Some("render_procedural_card_rgba8"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            });

        Ok(Self {
            adapter_info,
            device,
            queue,
            composite_rgba8_pipeline,
            color_convert_rgba8_pipeline,
            procedural_card_rgba8_pipeline,
        })
    }

    pub fn adapter_info(&self) -> &wgpu::AdapterInfo {
        &self.adapter_info
    }

    /// Compile an arbitrary Cutfile `code` node WGSL compute shader adhering to
    /// `@group(0) @binding(0) var<uniform> u: CutfileFrameUniforms;`.
    pub fn compile_code_shader(
        &self,
        label: &str,
        wgsl_source: &str,
        entry_point: &str,
    ) -> wgpu::ComputePipeline {
        let module = self
            .device
            .create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(label),
                source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(wgsl_source)),
            });
        self.device
            .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(label),
                layout: None,
                module: &module,
                entry_point: Some(entry_point),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            })
    }

    /// Execute the procedural card WGSL shader on GPU and read back an `RgbaFrame`.
    pub fn render_procedural_card(
        &self,
        uniforms: CutfileFrameUniforms,
    ) -> Result<RgbaFrame, GpuError> {
        let pixel_count = uniforms.width as usize * uniforms.height as usize;
        if pixel_count == 0 {
            return Err(GpuError::EmptyFrame);
        }
        let byte_len = (pixel_count * 4) as u64;

        let uniform_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-frame-uniforms"),
                contents: bytemuck::bytes_of(&uniforms),
                usage: wgpu::BufferUsages::UNIFORM,
            });

        let out_buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cutfile-procedural-out"),
            size: byte_len,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });

        let bind_group_layout = self.procedural_card_rgba8_pipeline.get_bind_group_layout(0);
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("cutfile-procedural-bg"),
            layout: &bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });

        let data = self.dispatch_and_readback(
            &self.procedural_card_rgba8_pipeline,
            &bind_group,
            &out_buf,
            byte_len,
            uniforms.width,
            uniforms.height,
        )?;

        Ok(RgbaFrame::from_raw(uniforms.width, uniforms.height, data))
    }

    /// Execute alpha-over compositing on GPU (`composite_over_rgba8`).
    pub fn composite_over(
        &self,
        base: &RgbaFrame,
        over: &RgbaFrame,
        opacity: f32,
        premultiplied: bool,
    ) -> Result<RgbaFrame, GpuError> {
        if base.width != over.width || base.height != over.height {
            return Err(GpuError::DimensionMismatch {
                base: (base.width, base.height),
                over: (over.width, over.height),
            });
        }
        let byte_len = base.pixels.len() as u64;
        if byte_len == 0 {
            return Err(GpuError::EmptyFrame);
        }

        let params = CompositeParams {
            width: base.width,
            height: base.height,
            opacity,
            premultiplied: u32::from(premultiplied),
        };

        let uniform_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-composite-params"),
                contents: bytemuck::bytes_of(&params),
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let base_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-composite-base"),
                contents: &base.pixels,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let over_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-composite-over"),
                contents: &over.pixels,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let out_buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cutfile-composite-out"),
            size: byte_len,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });

        let bind_group_layout = self.composite_rgba8_pipeline.get_bind_group_layout(0);
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("cutfile-composite-bg"),
            layout: &bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: base_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: over_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });

        let data = self.dispatch_and_readback(
            &self.composite_rgba8_pipeline,
            &bind_group,
            &out_buf,
            byte_len,
            base.width,
            base.height,
        )?;

        Ok(RgbaFrame::from_raw(base.width, base.height, data))
    }

    /// Execute S-Log3 -> Linear -> Rec.709 (+ optional 3D LUT) on GPU (`slog3_to_rec709_rgba8`).
    pub fn slog3_to_rec709(
        &self,
        src: &RgbaFrame,
        lut: Option<(&Lut3d, f32)>,
    ) -> Result<RgbaFrame, GpuError> {
        let byte_len = src.pixels.len() as u64;
        if byte_len == 0 {
            return Err(GpuError::EmptyFrame);
        }

        let (lut_size, lut_strength, lut_vec4s): (u32, f32, Vec<[f32; 4]>) = match lut {
            Some((l, strength)) if l.size >= 2 => {
                let entries = l
                    .entries
                    .iter()
                    .map(|c| [c[0], c[1], c[2], 1.0])
                    .collect();
                (l.size as u32, strength.clamp(0.0, 1.0), entries)
            }
            _ => (0, 0.0, vec![[0.0, 0.0, 0.0, 1.0]]),
        };

        let params = ColorConvertParams {
            width: src.width,
            height: src.height,
            lut_size,
            lut_strength,
        };

        let uniform_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-color-params"),
                contents: bytemuck::bytes_of(&params),
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let lut_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-color-lut3d"),
                contents: bytemuck::cast_slice(&lut_vec4s),
                usage: wgpu::BufferUsages::STORAGE,
            });
        let src_buf = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("cutfile-color-src"),
                contents: &src.pixels,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let dst_buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cutfile-color-dst"),
            size: byte_len,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });

        let bind_group_layout = self.color_convert_rgba8_pipeline.get_bind_group_layout(0);
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("cutfile-color-bg"),
            layout: &bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: lut_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: src_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: dst_buf.as_entire_binding(),
                },
            ],
        });

        let data = self.dispatch_and_readback(
            &self.color_convert_rgba8_pipeline,
            &bind_group,
            &dst_buf,
            byte_len,
            src.width,
            src.height,
        )?;

        Ok(RgbaFrame::from_raw(src.width, src.height, data))
    }

    fn dispatch_and_readback(
        &self,
        pipeline: &wgpu::ComputePipeline,
        bind_group: &wgpu::BindGroup,
        out_buf: &wgpu::Buffer,
        byte_len: u64,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, GpuError> {
        let staging_buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cutfile-staging-readback"),
            size: byte_len,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("cutfile-compute-encoder"),
            });
        {
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("cutfile-compute-pass"),
                timestamp_writes: None,
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, bind_group, &[]);
            let wg_x = width.div_ceil(16);
            let wg_y = height.div_ceil(16);
            pass.dispatch_workgroups(wg_x, wg_y, 1);
        }
        encoder.copy_buffer_to_buffer(out_buf, 0, &staging_buf, 0, byte_len);
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging_buf.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        self.device.poll(wgpu::Maintain::Wait);
        match rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(GpuError::BufferMap(e.to_string())),
            Err(e) => return Err(GpuError::BufferMap(e.to_string())),
        }

        let mapped = slice.get_mapped_range();
        let out = mapped.to_vec();
        drop(mapped);
        staging_buf.unmap();
        Ok(out)
    }
}
