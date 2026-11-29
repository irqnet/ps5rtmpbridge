# SPDX-License-Identifier: AGPL-3.0-only
#
# ps5bridge: a headless libchiaki shim.
# Builds chiaki-ng's libchiaki from source (CHIAKI_SOURCE_DIR) with every
# GUI/decoder/input feature switched off and links it statically.

cmake_minimum_required(VERSION 3.16)
project(ps5bridge C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)

set(CHIAKI_SOURCE_DIR "" CACHE PATH "Path to a chiaki-ng source checkout (with submodules)")
if(NOT CHIAKI_SOURCE_DIR OR NOT EXISTS "${CHIAKI_SOURCE_DIR}/lib/CMakeLists.txt")
	message(FATAL_ERROR "Set -DCHIAKI_SOURCE_DIR=/path/to/chiaki-ng")
endif()

# Headless libchiaki: no Qt, no CLI, no tests, no decoders, no controller extras.
set(CHIAKI_ENABLE_GUI OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_CLI OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_TESTS OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_BOREALIS OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_ANDROID OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_STEAM_SHORTCUT OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_SETSU OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_STEAMDECK_NATIVE OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_FFMPEG_DECODER OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_PI_DECODER OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_SPEEX OFF CACHE STRING "" FORCE)
set(CHIAKI_LIB_ENABLE_OPUS ON CACHE BOOL "" FORCE)

add_subdirectory("${CHIAKI_SOURCE_DIR}" chiaki EXCLUDE_FROM_ALL)

find_package(PkgConfig REQUIRED)
pkg_check_modules(LIBAV REQUIRED IMPORTED_TARGET libavformat libavcodec libavutil)
find_package(Threads REQUIRED)

add_executable(ps5bridge
	src/main.c
	src/util.c
	src/stream.c
	src/output.c)
target_include_directories(ps5bridge PRIVATE src)
target_compile_options(ps5bridge PRIVATE -Wall -Wextra -Wno-unused-parameter)
target_link_libraries(ps5bridge chiaki-lib PkgConfig::LIBAV Threads::Threads m)

install(TARGETS ps5bridge RUNTIME DESTINATION bin)
