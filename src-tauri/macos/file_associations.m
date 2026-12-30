#include <stdbool.h>
#include <string.h>
#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

// All returned strings are independent of the autorelease pool and owned by Rust.
static char *json(NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL];
    return data.bytes ? strndup(data.bytes, data.length) : NULL;
}

void folio_free_string(char *value) {
    free(value);
}

char *folio_runtime(void) {
    @autoreleasepool {
        NSBundle *bundle = NSBundle.mainBundle;
        NSURL *url = bundle.bundleURL;
        BOOL packaged = [url.pathExtension.lowercaseString isEqualToString:@"app"];
        BOOL supported = NO;
        if (@available(macOS 12.0, *)) {
            supported = YES;
        }
        return json(@{@"supported": @(supported),
                      @"appBundlePath": packaged && url.path ? url.path : NSNull.null,
                      @"appBundleId": bundle.bundleIdentifier ?: NSNull.null});
    }
}

char *folio_handler(const char *extension) {
    if (!extension) return NULL;
    @autoreleasepool {
        if (@available(macOS 12.0, *)) {
            NSString *ext = [NSString stringWithUTF8String:extension];
            if (!ext.length) return NULL;
            UTType *type = [UTType typeWithFilenameExtension:ext];
            if (!type) return json(@{});
            NSURL *url = [NSWorkspace.sharedWorkspace URLForApplicationToOpenContentType:type];
            if (!url.path.length) return json(@{@"uti": type.identifier});
            NSBundle *bundle = [NSBundle bundleWithURL:url];
            NSString *name = [NSFileManager.defaultManager displayNameAtPath:url.path];
            return json(@{@"uti": type.identifier, @"current": @{
                @"appName": name ?: url.lastPathComponent ?: url.path,
                @"bundleId": bundle.bundleIdentifier ?: NSNull.null,
                @"appPath": url.path,
                @"uti": type.identifier
            }});
        }
        return json(@{});
    }
}

// The result is independent of both UTF-8 conversion and error allocation.
static bool fail(char **outError, const char *message) {
    if (outError) *outError = strdup(message ?: "系统未提供错误详情");
    return false;
}

bool folio_set_handler(const char *identifier, const char *path, const char *expectedID,
                       char **outError) {
    @autoreleasepool {
        if (outError) *outError = NULL;
        if (!identifier || !path) return fail(outError, "缺少文件类型或应用路径");
        if (@available(macOS 12.0, *)) {
            if (NSThread.isMainThread) return fail(outError, "不能在主线程等待默认应用设置");
            NSString *uti = [NSString stringWithUTF8String:identifier];
            NSString *appPath = [NSString stringWithUTF8String:path];
            NSString *bundleID = expectedID ? [NSString stringWithUTF8String:expectedID] : nil;
            if (!uti.length || !appPath.length || (expectedID && !bundleID.length))
                return fail(outError, "应用路径或类型无效");
            UTType *type = [UTType typeWithIdentifier:uti];
            if (!type) return fail(outError, "无法识别文件类型");
            NSURL *url = [NSURL fileURLWithPath:appPath isDirectory:YES];
            NSBundle *bundle = [NSBundle bundleWithURL:url];
            if (!bundle.executableURL || (bundleID && ![bundle.bundleIdentifier isEqualToString:bundleID]))
                return fail(outError, "应用已卸载或路径指向其他应用");

            // ARC retains the semaphore and result for a callback arriving after timeout.
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            if (!done) return fail(outError, "无法创建系统确认信号量");
            __block NSError *failure = nil;
            [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:url
                toOpenContentType:type completionHandler:^(NSError *error) {
                    failure = error;
                    dispatch_semaphore_signal(done);
                }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC)))
                return fail(outError, "系统确认超时，请刷新默认应用状态");
            if (failure) return fail(outError, failure.localizedDescription.UTF8String);
            return true;
        }
        return fail(outError, "管理默认应用需要 macOS 12 或更高版本");
    }
}
