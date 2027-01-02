#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static const NSTimeInterval kHoldSeconds = 15;

@interface BulwarkWebViewWarmUp : NSObject
@end

@implementation BulwarkWebViewWarmUp

static WKWebView *warmView;

+ (void)load {
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  [center addObserver:self selector:@selector(sceneWillConnect) name:UISceneWillConnectNotification object:nil];
  [center addObserver:self selector:@selector(releaseView) name:UIApplicationDidReceiveMemoryWarningNotification object:nil];
}

+ (void)sceneWillConnect {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    dispatch_async(dispatch_get_main_queue(), ^{
      [self warmUp];
    });
  });
}

+ (void)warmUp {
  WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
  configuration.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
  warmView = [[WKWebView alloc] initWithFrame:CGRectMake(0, 0, 1, 1) configuration:configuration];
  [warmView loadHTMLString:@"<!doctype html><html><body></body></html>" baseURL:nil];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kHoldSeconds * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    [self releaseView];
  });
}

+ (void)releaseView {
  warmView = nil;
}

@end
