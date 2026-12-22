cmake_minimum_required(VERSION 3.21)
project(inkboard LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

find_package(Qt6 REQUIRED COMPONENTS Core Gui Network Qml Quick DBus Concurrent WebEngineCore WebEngineQuick Test)

# Everything but main.cpp, shared by the app and the tests, so each source
# compiles once and a new file in src/ needs no line here.
file(GLOB inkboard_sources CONFIGURE_DEPENDS src/*.cpp src/*.h)
list(REMOVE_ITEM inkboard_sources ${CMAKE_SOURCE_DIR}/src/main.cpp)
add_library(inkboard_core STATIC ${inkboard_sources})
target_include_directories(inkboard_core PUBLIC src)
target_link_libraries(inkboard_core PUBLIC
  Qt6::Core Qt6::Gui Qt6::Network Qt6::Qml Qt6::Quick Qt6::DBus Qt6::Concurrent
  Qt6::WebEngineCore Qt6::WebEngineQuick)
target_compile_options(inkboard_core PUBLIC -Wall -Wextra)

# The page (web/) is compiled into the binary and served as inkboard://app/.
file(GLOB_RECURSE web_files CONFIGURE_DEPENDS RELATIVE ${CMAKE_SOURCE_DIR} web/*)
list(FILTER web_files EXCLUDE REGEX "README\\.md$")

add_executable(inkboard src/main.cpp src/resources.qrc)
target_link_libraries(inkboard PRIVATE inkboard_core)
qt_add_resources(inkboard "web" PREFIX "/" FILES ${web_files})

enable_testing()
add_executable(inkboard_tests tests/inkboard_tests.cpp src/resources.qrc)
target_link_libraries(inkboard_tests PRIVATE inkboard_core Qt6::Test)
qt_add_resources(inkboard_tests "web_tests" PREFIX "/" FILES ${web_files})
add_test(NAME inkboard_tests COMMAND inkboard_tests)
set_tests_properties(inkboard_tests PROPERTIES ENVIRONMENT QT_QPA_PLATFORM=offscreen)

# `cmake --install build --prefix ~/.local` puts the app in the launcher.
include(GNUInstallDirs)
install(TARGETS inkboard RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(FILES share/inkboard.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
install(FILES share/inkboard.svg DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/scalable/apps)
