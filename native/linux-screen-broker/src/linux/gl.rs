//! Composes the display's planes on the GPU, scaled, and reads the result back.
//!
//! The three libraries are loaded when they are needed, so the build needs no graphics packages.
//! All OpenGL calls happen on the thread that made the `Painter`.
use super::kms::{Kind, Plane, Scene, Shared};
use crate::picture::taps;
use libc::RTLD_NODELETE;
use libloading::{Library, os::unix};
use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
use std::fs::File;
use std::os::fd::AsRawFd;
use std::ptr::{null, null_mut};

type Handle = *mut c_void;

macro_rules! library {
    ($name:ident, $file:literal, { $($function:ident: fn($($argument:ty),*) $(-> $result:ty)?;)* }) => {
        #[allow(non_snake_case)]
        struct $name {
            $($function: unsafe extern "C" fn($($argument),*) $(-> $result)?,)*
            _library: Library,
        }
        impl $name {
            fn load() -> Result<Self, String> {
                // SAFETY: a system graphics library; each signature is copied from its C header.
                unsafe {
                    // Never unloaded: each load of Mesa takes room for its thread variables that the
                    // loader does not give back, and after about 190 loads there is none left.
                    let library: Library = unix::Library::open(
                        Some($file),
                        unix::RTLD_NOW | unix::RTLD_LOCAL | RTLD_NODELETE,
                    )
                    .map_err(|error| error.to_string())?
                    .into();
                    Ok(Self {
                        $($function: *library
                            .get(concat!(stringify!($function), "\0"))
                            .map_err(|error| error.to_string())?,)*
                        _library: library,
                    })
                }
            }
        }
    };
}

library!(Gbm, "libgbm.so.1", {
    gbm_create_device: fn(c_int) -> Handle;
    gbm_device_destroy: fn(Handle);
});

library!(Egl, "libEGL.so.1", {
    eglGetPlatformDisplay: fn(c_uint, Handle, *const isize) -> Handle;
    eglInitialize: fn(Handle, *mut c_int, *mut c_int) -> c_uint;
    eglTerminate: fn(Handle) -> c_uint;
    eglBindAPI: fn(c_uint) -> c_uint;
    eglCreateContext: fn(Handle, Handle, Handle, *const c_int) -> Handle;
    eglDestroyContext: fn(Handle, Handle) -> c_uint;
    eglMakeCurrent: fn(Handle, Handle, Handle, Handle) -> c_uint;
    eglReleaseThread: fn() -> c_uint;
    eglGetProcAddress: fn(*const c_char) -> Option<unsafe extern "C" fn()>;
    eglGetError: fn() -> c_int;
});

library!(Gles, "libGLESv2.so.2", {
    glCreateShader: fn(c_uint) -> c_uint;
    glShaderSource: fn(c_uint, c_int, *const *const c_char, *const c_int);
    glCompileShader: fn(c_uint);
    glGetShaderiv: fn(c_uint, c_uint, *mut c_int);
    glCreateProgram: fn() -> c_uint;
    glAttachShader: fn(c_uint, c_uint);
    glLinkProgram: fn(c_uint);
    glGetProgramiv: fn(c_uint, c_uint, *mut c_int);
    glUseProgram: fn(c_uint);
    glGetUniformLocation: fn(c_uint, *const c_char) -> c_int;
    glUniform1f: fn(c_int, f32);
    glUniform2i: fn(c_int, c_int, c_int);
    glUniform2f: fn(c_int, f32, f32);
    glUniform4f: fn(c_int, f32, f32, f32, f32);
    glGenTextures: fn(c_int, *mut c_uint);
    glDeleteTextures: fn(c_int, *const c_uint);
    glBindTexture: fn(c_uint, c_uint);
    glTexParameteri: fn(c_uint, c_uint, c_int);
    glTexStorage2D: fn(c_uint, c_int, c_uint, c_int, c_int);
    glGenFramebuffers: fn(c_int, *mut c_uint);
    glBindFramebuffer: fn(c_uint, c_uint);
    glFramebufferTexture2D: fn(c_uint, c_uint, c_uint, c_uint, c_int);
    glCheckFramebufferStatus: fn(c_uint) -> c_uint;
    glViewport: fn(c_int, c_int, c_int, c_int);
    glClearColor: fn(f32, f32, f32, f32);
    glClear: fn(c_uint);
    glEnable: fn(c_uint);
    glDisable: fn(c_uint);
    glBlendFunc: fn(c_uint, c_uint);
    glDrawArrays: fn(c_uint, c_int, c_int);
    glReadPixels: fn(c_int, c_int, c_int, c_int, c_uint, c_uint, *mut c_void);
    glGetError: fn() -> c_uint;
    glGetString: fn(c_uint) -> *const c_char;
});

type CreateImage = unsafe extern "C" fn(Handle, Handle, c_uint, Handle, *const c_int) -> Handle;
type DestroyImage = unsafe extern "C" fn(Handle, Handle) -> c_uint;
type ImageTarget = unsafe extern "C" fn(c_uint, Handle);

const PLATFORM_GBM: c_uint = 0x31D7;
const ES_API: c_uint = 0x30A0;
const NONE: c_int = 0x3038;
const LINUX_DMA_BUF: c_uint = 0x3270;
const TEXTURE_2D: c_uint = 0x0DE1;
const TEXTURE_EXTERNAL: c_uint = 0x8D65;
const FRAMEBUFFER: c_uint = 0x8D40;
const BLEND: c_uint = 0x0BE2;
const RGBA: c_uint = 0x1908;
/// `EGL_DMA_BUF_PLANEn_` fd, offset, pitch, modifier low, modifier high.
const PARTS: [[c_int; 5]; 4] = [
    [0x3272, 0x3273, 0x3274, 0x3443, 0x3444],
    [0x3275, 0x3276, 0x3277, 0x3445, 0x3446],
    [0x3278, 0x3279, 0x327A, 0x3447, 0x3448],
    [0x3440, 0x3441, 0x3442, 0x3449, 0x344A],
];

const VERTEX: &CStr = c"#version 300 es
uniform vec4 place, source;
out vec2 at;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  at = source.xy + corner * source.zw;
  gl_Position = vec4((place.xy + corner * place.zw) * 2.0 - 1.0, 0.0, 1.0);
}";

const FRAGMENT: &CStr = c"#version 300 es
#extension GL_OES_EGL_image_external_essl3 : require
precision highp float;
uniform samplerExternalOES image;
uniform vec2 pixel;
uniform ivec2 taps;
uniform float alpha, opaque;
in vec2 at;
out vec4 color;
void main() {
  vec4 sum = vec4(0.0);
  for (int y = 0; y < taps.y; y++)
    for (int x = 0; x < taps.x; x++)
      sum += texture(image, at + ((vec2(x, y) + 0.5) / vec2(taps) - 0.5) * pixel);
  sum /= float(taps.x * taps.y);
  color = opaque > 0.5 ? vec4(sum.rgb, 1.0) : sum * alpha;
}";

struct Uniforms {
    place: c_int,
    source: c_int,
    pixel: c_int,
    taps: c_int,
    alpha: c_int,
    opaque: c_int,
}

pub struct Painter {
    gles: Gles,
    screen: Screen,
    create_image: CreateImage,
    destroy_image: DestroyImage,
    image_target: ImageTarget,
    uniforms: Uniforms,
    texture: c_uint,
    size: (u32, u32),
}

/// The display connection and context, undone in order when it is dropped.
struct Screen {
    egl: Egl,
    gbm: Gbm,
    device: Handle,
    display: Handle,
    context: Handle,
    _node: File,
}

impl Drop for Screen {
    fn drop(&mut self) {
        // SAFETY: the handles are this struct's own, or null, which each call is spared.
        unsafe {
            if !self.display.is_null() {
                (self.egl.eglMakeCurrent)(self.display, null_mut(), null_mut(), null_mut());
                if !self.context.is_null() {
                    (self.egl.eglDestroyContext)(self.display, self.context);
                }
                (self.egl.eglTerminate)(self.display);
                (self.egl.eglReleaseThread)();
            }
            if !self.device.is_null() {
                (self.gbm.gbm_device_destroy)(self.device);
            }
        }
    }
}

impl Screen {
    fn open(node: File) -> Result<Self, String> {
        let mut screen = Self {
            egl: Egl::load()?,
            gbm: Gbm::load()?,
            device: null_mut(),
            display: null_mut(),
            context: null_mut(),
            _node: node,
        };
        let attributes = [0x3098, 3, NONE]; // EGL_CONTEXT_CLIENT_VERSION
        // SAFETY: the node outlives the device, each result is checked before it is used, and the
        // attribute list ends with EGL_NONE.
        unsafe {
            screen.device = (screen.gbm.gbm_create_device)(screen._node.as_raw_fd());
            if screen.device.is_null() {
                return Err("no gbm device".into());
            }
            screen.display =
                (screen.egl.eglGetPlatformDisplay)(PLATFORM_GBM, screen.device, null());
            if screen.display.is_null()
                || (screen.egl.eglInitialize)(screen.display, null_mut(), null_mut()) == 0
                || (screen.egl.eglBindAPI)(ES_API) == 0
            {
                return Err("no EGL display".into());
            }
            screen.context = (screen.egl.eglCreateContext)(
                screen.display,
                null_mut(),
                null_mut(),
                attributes.as_ptr(),
            );
            if screen.context.is_null()
                || (screen.egl.eglMakeCurrent)(
                    screen.display,
                    null_mut(),
                    null_mut(),
                    screen.context,
                ) == 0
            {
                return Err("no GL context".into());
            }
        }
        Ok(screen)
    }

    fn extension(&self, name: &CStr) -> Result<unsafe extern "C" fn(), String> {
        // SAFETY: the name is a C string, and a missing function comes back as null.
        unsafe { (self.egl.eglGetProcAddress)(name.as_ptr()) }
            .ok_or_else(|| format!("no {}", name.to_string_lossy()))
    }
}

fn program(gles: &Gles) -> Result<c_uint, String> {
    // SAFETY: a context is current, the sources are C strings, and both states are checked.
    unsafe {
        let program = (gles.glCreateProgram)();
        for (kind, source) in [(0x8B31, VERTEX), (0x8B30, FRAGMENT)] {
            let shader = (gles.glCreateShader)(kind);
            (gles.glShaderSource)(shader, 1, &source.as_ptr(), null());
            (gles.glCompileShader)(shader);
            let mut sound = 0;
            (gles.glGetShaderiv)(shader, 0x8B81, &mut sound);
            if sound == 0 {
                return Err("shader refused".into());
            }
            (gles.glAttachShader)(program, shader);
        }
        (gles.glLinkProgram)(program);
        let mut sound = 0;
        (gles.glGetProgramiv)(program, 0x8B82, &mut sound);
        if sound == 0 {
            return Err("program refused".into());
        }
        (gles.glUseProgram)(program);
        Ok(program)
    }
}

/// What Mesa calls its renderers that need no graphics card.
fn is_software(renderer: &str) -> bool {
    ["llvmpipe", "softpipe", "swrast"]
        .iter()
        .any(|name| renderer.to_ascii_lowercase().contains(name))
}

/// The attributes that describe shared memory to EGL.
fn attributes(shared: &Shared) -> Vec<c_int> {
    let mut list = vec![
        0x3057,
        shared.width as c_int,
        0x3056,
        shared.height as c_int,
    ];
    list.extend([0x3271, shared.format as c_int]);
    for (names, (fd, offset, pitch)) in PARTS.iter().zip(&shared.parts) {
        list.extend([names[0], fd.as_raw_fd()]);
        list.extend([names[1], *offset as c_int]);
        list.extend([names[2], *pitch as c_int]);
        if let Some(modifier) = shared.modifier {
            list.extend([names[3], modifier as u32 as c_int]);
            list.extend([names[4], (modifier >> 32) as u32 as c_int]);
        }
    }
    list.push(NONE);
    list
}

impl Painter {
    pub fn open(node: File) -> Result<Self, String> {
        let screen = Screen::open(node)?;
        let gles = Gles::load()?;
        let create = screen.extension(c"eglCreateImageKHR")?;
        let destroy = screen.extension(c"eglDestroyImageKHR")?;
        let target = screen.extension(c"glEGLImageTargetTexture2DOES")?;
        let program = program(&gles)?;
        // SAFETY: a context is current; the three functions have the signatures their extensions
        // give them.
        unsafe {
            let uniform = |name: &CStr| (gles.glGetUniformLocation)(program, name.as_ptr());
            let uniforms = Uniforms {
                place: uniform(c"place"),
                source: uniform(c"source"),
                pixel: uniform(c"pixel"),
                taps: uniform(c"taps"),
                alpha: uniform(c"alpha"),
                opaque: uniform(c"opaque"),
            };
            let mut framebuffer = 0;
            (gles.glGenFramebuffers)(1, &mut framebuffer);
            (gles.glBindFramebuffer)(FRAMEBUFFER, framebuffer);
            (gles.glClearColor)(0.0, 0.0, 0.0, 1.0);
            (gles.glBlendFunc)(1, 0x0303); // premultiplied alpha
            Ok(Self {
                gles,
                create_image: std::mem::transmute::<unsafe extern "C" fn(), CreateImage>(create),
                destroy_image: std::mem::transmute::<unsafe extern "C" fn(), DestroyImage>(destroy),
                image_target: std::mem::transmute::<unsafe extern "C" fn(), ImageTarget>(target),
                screen,
                uniforms,
                texture: 0,
                size: (0, 0),
            })
        }
    }

    /// Whether the processor draws, because the card has no 3D or no driver for it.
    pub fn is_software(&self) -> bool {
        // SAFETY: a context is current, and the name stays as long as it does. It is null on failure.
        let name = unsafe {
            let name = (self.gles.glGetString)(0x1F01); // GL_RENDERER
            (!name.is_null()).then(|| CStr::from_ptr(name).to_string_lossy())
        };
        name.is_none_or(|name| is_software(&name))
    }

    fn resize(&mut self, size: (u32, u32)) -> Result<(), String> {
        if size == self.size {
            return Ok(());
        }
        let gl = &self.gles;
        let (width, height) = (size.0 as c_int, size.1 as c_int);
        // SAFETY: a context is current, and the texture name is a live local or field.
        let status = unsafe {
            (gl.glDeleteTextures)(1, &self.texture);
            (gl.glGenTextures)(1, &mut self.texture);
            (gl.glBindTexture)(TEXTURE_2D, self.texture);
            (gl.glTexStorage2D)(TEXTURE_2D, 1, 0x8058, width, height);
            (gl.glFramebufferTexture2D)(FRAMEBUFFER, 0x8CE0, TEXTURE_2D, self.texture, 0);
            (gl.glViewport)(0, 0, width, height);
            (gl.glCheckFramebufferStatus)(FRAMEBUFFER)
        };
        if status != 0x8CD5 {
            self.size = (0, 0);
            return Err("no target".into());
        }
        self.size = size;
        Ok(())
    }

    /// Draws a scene at `size` and leaves its pixels, top row first, in `pixels`.
    pub fn paint(
        &mut self,
        scene: &Scene,
        memory: &[Shared],
        size: (u32, u32),
        pixels: &mut Vec<u8>,
    ) -> Result<(), String> {
        self.resize(size)?;
        // SAFETY: a context is current; 0x4000 is the colour buffer.
        unsafe { (self.gles.glClear)(0x4000) };
        for (plane, shared) in scene.planes.iter().zip(memory) {
            self.plane(scene, plane, shared)?;
        }
        pixels.resize(size.0 as usize * size.1 as usize * 4, 0);
        // SAFETY: the buffer was just made as large as width x height x 4 bytes.
        let error = unsafe {
            (self.gles.glReadPixels)(
                0,
                0,
                size.0 as c_int,
                size.1 as c_int,
                RGBA,
                0x1401,
                pixels.as_mut_ptr().cast(),
            );
            (self.gles.glGetError)()
        };
        if error != 0 {
            return Err(format!("GL error {error:#x}"));
        }
        Ok(())
    }

    fn plane(&self, scene: &Scene, plane: &Plane, shared: &Shared) -> Result<(), String> {
        let gl = &self.gles;
        let at = &self.uniforms;
        let (across, down) = (scene.width as f32, scene.height as f32);
        let [x, y, width, height] = plane.place;
        // Its size in the picture, in pixels.
        let shown = (
            (width / across * self.size.0 as f32).max(1.0),
            (height / down * self.size.1 as f32).max(1.0),
        );
        let [left, top, wide, high] = plane.source;
        let (full_width, full_height) = (shared.width as f32, shared.height as f32);
        let source = [
            left / full_width,
            top / full_height,
            wide / full_width,
            high / full_height,
        ];
        let taps = (
            taps(wide as u32, shown.0 as u32) as c_int,
            taps(high as u32, shown.1 as u32) as c_int,
        );
        let attributes = attributes(shared);
        let opaque = plane.kind == Kind::Primary;
        // SAFETY: a context is current, the attribute list ends with EGL_NONE and its file
        // descriptors are open, and the image and texture are freed before returning.
        unsafe {
            let image = (self.create_image)(
                self.screen.display,
                null_mut(),
                LINUX_DMA_BUF,
                null_mut(),
                attributes.as_ptr(),
            );
            if image.is_null() {
                return Err(format!(
                    "image refused {:#x}",
                    (self.screen.egl.eglGetError)()
                ));
            }
            let mut texture = 0;
            (gl.glGenTextures)(1, &mut texture);
            (gl.glBindTexture)(TEXTURE_EXTERNAL, texture);
            (gl.glTexParameteri)(TEXTURE_EXTERNAL, 0x2801, 0x2601);
            (gl.glTexParameteri)(TEXTURE_EXTERNAL, 0x2800, 0x2601);
            (self.image_target)(TEXTURE_EXTERNAL, image);
            (gl.glUniform4f)(
                at.place,
                x / across,
                y / down,
                width / across,
                height / down,
            );
            (gl.glUniform4f)(at.source, source[0], source[1], source[2], source[3]);
            (gl.glUniform2f)(at.pixel, source[2] / shown.0, source[3] / shown.1);
            (gl.glUniform2i)(at.taps, taps.0, taps.1);
            (gl.glUniform1f)(at.alpha, plane.alpha);
            (gl.glUniform1f)(at.opaque, if opaque { 1.0 } else { 0.0 });
            if opaque {
                (gl.glDisable)(BLEND);
            } else {
                (gl.glEnable)(BLEND);
            }
            (gl.glDrawArrays)(5, 0, 4);
            (gl.glDeleteTextures)(1, &texture);
            (self.destroy_image)(self.screen.display, image);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::is_software;

    #[test]
    fn tells_a_renderer_without_a_card() {
        assert!(is_software("llvmpipe (LLVM 21.1.8, 256 bits)"));
        assert!(is_software("softpipe"));
        assert!(!is_software("Mesa Intel(R) Graphics (ADL GT2)"));
        assert!(!is_software("virgl (Mesa Intel(R) Graphics)"));
        assert!(!is_software(
            "AMD Radeon 780M Graphics (radeonsi, phoenix, LLVM 21.1.8)"
        ));
    }
}
