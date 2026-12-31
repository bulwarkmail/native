#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(BulwarkDns, NSObject)
RCT_EXTERN_METHOD(querySrv:(NSString *)name timeoutMs:(double)timeoutMs resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(queryMx:(NSString *)name timeoutMs:(double)timeoutMs resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
@end
