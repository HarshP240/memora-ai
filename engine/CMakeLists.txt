cmake_minimum_required(VERSION 3.16)
project(memora_engine VERSION 0.1.0 LANGUAGES C)

set(CMAKE_C_STANDARD 17)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_C_VISIBILITY_PRESET hidden)

option(MEMORA_SANITIZE "Build with AddressSanitizer + UndefinedBehaviorSanitizer" OFF)
option(MEMORA_WERROR "Treat warnings as errors" ON)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release)
endif()

add_compile_options(-Wall -Wextra -Wpedantic -Wshadow -Wstrict-prototypes)
if(MEMORA_WERROR)
  add_compile_options(-Werror)
endif()
if(MEMORA_SANITIZE)
  add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=undefined)
  add_link_options(-fsanitize=address,undefined)
endif()

include_directories(include)

# One object library, two flavours: static for tests/tools, shared for Python ctypes.
add_library(memora_obj OBJECT src/memora.c)
add_library(memora_static STATIC $<TARGET_OBJECTS:memora_obj>)
add_library(memora SHARED $<TARGET_OBJECTS:memora_obj>)
set_target_properties(memora PROPERTIES VERSION ${PROJECT_VERSION} SOVERSION 0)

add_executable(memora_cli tools/memora_cli.c)
target_link_libraries(memora_cli memora_static)

add_executable(bench_strategies benchmarks/bench_strategies.c)
target_link_libraries(bench_strategies memora_static)

enable_testing()
add_executable(test_unit tests/test_unit.c)
target_link_libraries(test_unit memora_static)
add_executable(test_random tests/test_random.c)
target_link_libraries(test_random memora_static)
add_executable(test_whitebox tests/test_whitebox.c) # includes memora.c directly to corrupt internals
add_test(NAME unit COMMAND test_unit)
add_test(NAME randomized COMMAND test_random)
add_test(NAME whitebox_validator COMMAND test_whitebox)
add_test(NAME cli_golden COMMAND ${CMAKE_COMMAND}
  -DCLI=$<TARGET_FILE:memora_cli>
  -DSCRIPT=${CMAKE_CURRENT_SOURCE_DIR}/tests/cli_demo.txt
  -DEXPECTED=${CMAKE_CURRENT_SOURCE_DIR}/tests/cli_demo.expected
  -P ${CMAKE_CURRENT_SOURCE_DIR}/tests/run_cli_golden.cmake)
