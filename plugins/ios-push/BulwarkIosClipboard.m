#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(BulwarkIosClipboard, NSObject)

RCT_EXTERN_METHOD(copySensitive:(NSString *)value resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)

@end
